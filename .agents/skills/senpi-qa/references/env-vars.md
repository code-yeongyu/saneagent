# Environment variables

## Isolation (set by the QA harness — do not set these yourself for real use)

| Var | Purpose |
|---|---|
| `SENPI_CODING_AGENT_DIR` | Agent config dir (auth.json, models.json, settings, sessions). QA points it at a temp sandbox so the real `~/.senpi/agent` is untouched. |
| `HOME` / `USERPROFILE` | Pointed at the sandbox root by `makeSandbox()` so HOME-derived senpi paths (package discovery, omo-native detection, omo-local-update) cannot reach the real user home. |
| `SENPI_OMO_LOCAL_UPDATE` | Set to `0` in the sandbox env so the beta omo-local-update path swap stays disarmed during QA runs. |
| `SENPI_CODING_AGENT_SESSION_DIR` | Session storage dir. QA points it at the sandbox. |
| `PI_OFFLINE` | `1` disables startup network operations. QA always sets it. |
| `PI_TELEMETRY` | `0` disables install telemetry. QA always sets it. |
| `PI_PACKAGE_DIR` | Override package asset dir (Nix/Guix). `makeSandbox()` scrubs every inherited `*_PACKAGE_DIR`, so a QA child always resolves its own package (senpi#6839). |

The fused-equivalence harness (`scripts/scenarios/fused-equivalence-qa.mjs`, compare and record) goes further: before
anything else it deletes every inherited `OMO_*`, `SENPI_*` and `PI_*` variable from its own environment and prints the
names it removed as `eq-env-guard scrubbed=<names>` on stderr (`scripts/lib/equivalence-env-guard.mjs`). Only the CI
temp-guard plumbing (`SENPI_TEST_TEMP_GUARD`, `SENPI_TEST_TEMP_REGISTRY`) passes through; every variable a child needs,
the harness sets on the child itself. An agent shell's variables (agent dirs, brand, runtime, session and timing knobs)
once reached the CLI children and produced hundreds of false O6 event-order diffs, so an EQ run no longer depends on the
caller starting it under `env -i`.

Names derive from `piConfig.name` ("senpi") in
`packages/coding-agent/package.json`:
`ENV_AGENT_DIR = SENPI_CODING_AGENT_DIR`,
`ENV_SESSION_DIR = SENPI_CODING_AGENT_SESSION_DIR` (see
`packages/coding-agent/src/config.ts`). Real config dir: `~/.senpi/agent/`.

## Provider keys (source of truth: `packages/ai/src/env-api-keys.ts`)

The first present key wins; `devenv-setup.mjs` seeds `.env.local` from it.

`ANTHROPIC_API_KEY`, `ANTHROPIC_OAUTH_TOKEN`, `OPENAI_API_KEY`, `BAI_API_KEY`, `OLLAMA_API_KEY`,
`AZURE_OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, `NVIDIA_API_KEY`, `GEMINI_API_KEY`,
`GROQ_API_KEY`, `CEREBRAS_API_KEY`, `XAI_API_KEY`, `FIREWORKS_API_KEY`,
`TOGETHER_API_KEY`, `OPENROUTER_API_KEY`, `AI_GATEWAY_API_KEY`, `OPENGATEWAY_API_KEY`,
`ZAI_API_KEY`,
`MISTRAL_API_KEY`, `MINIMAX_API_KEY`, `MOONSHOT_API_KEY`, `KIMI_API_KEY`,
`OPENCODE_API_KEY`, `CLOUDFLARE_API_KEY` (+ `CLOUDFLARE_ACCOUNT_ID` /
`CLOUDFLARE_GATEWAY_ID`), `XIAOMI_API_KEY` (+ regional token-plan keys),
`ALIBABA_TOKEN_PLAN_API_KEY`,
`HF_TOKEN`, and the AWS Bedrock / Google Vertex variable sets.

OAuth-only subscription providers have no env key: `openai-codex` and
`cursor` (Cursor's model catalog is per account, discovered via
`GetUsableModels` after `/login cursor`; chat rides the `cursor-agent`
HTTP/2 Connect protocol, which the standard OpenAI/Anthropic mock-loop
channels do not emulate).

When you add a provider, add its key here AND to the `.devcontainer`
`secrets` block AND keep `env-api-keys.ts` as the source of truth.

## Custom provider (mock loop)

A custom provider lives in `models.json` under `SENPI_CODING_AGENT_DIR`, not an
env var. See `references/mock-loop.md` for the shape (`baseUrl`, `apiKey`,
`api: "openai-completions"`, `models[]`).
