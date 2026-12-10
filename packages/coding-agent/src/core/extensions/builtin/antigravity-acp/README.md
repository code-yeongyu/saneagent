# antigravity-acp

Senpi / OmO provider extension that drives the official `agy acp` (Antigravity CLI Agent Client Protocol) binary over JSON-RPC 2.0 stdio and bridges Senpi host tools over a loopback HTTP MCP server (`senpi-host`).

- **No credential storage or token proxying:** `agy` manages its own authentication using `GEMINI_API_KEY` (`gemini-api-key`) or Vertex AI / Gemini Enterprise (`agent-platform`).
- **Explicit opt-in:** Disabled until opted in via `antigravityAcpProvider.enabled: true` in your active global settings file (`settings.jsonc` when present, else `settings.json` under `~/.senpi/agent/` or `~/.omo/agent/`), `SENPI_ANTIGRAVITY_ACP_ENABLED=true`, or `/login antigravity-acp`. Project-level settings cannot enable the provider or set `executablePath`.

## Configuration

In your active global agent settings file (`settings.jsonc` or `settings.json` under `~/.senpi/agent/` or `~/.omo/agent/`):

```json
{
  "antigravityAcpProvider": {
    "enabled": true,
    "authMethod": "gemini-api-key",
    "resumeMode": "auto"
  }
}
```

### Supported `authMethod` values
- `"gemini-api-key"` (default) — passes `GEMINI_API_KEY` to `agy` (Google's documented path for external agent harnesses).
- `"agent-platform"` — passes `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`, and `GOOGLE_APPLICATION_CREDENTIALS` for Vertex AI / Gemini Enterprise.

### Environment overrides
- `SENPI_ANTIGRAVITY_ACP_ENABLED` (`true` / `false`)
- `SENPI_ANTIGRAVITY_ACP_EXECUTABLE` (custom path to `agy`)
- `SENPI_ANTIGRAVITY_ACP_AUTH_METHOD` (`gemini-api-key` | `agent-platform`)
- `SENPI_ANTIGRAVITY_ACP_RESUME` (`auto` | `off`)

## Use an existing Antigravity subscription for a task

Sign in with the official Antigravity CLI first. In your active global settings file (`settings.jsonc` or `settings.json`), opt in to delegation separately from the API-key or Agent Platform model provider:

```json
{
  "antigravityAcpProvider": {
    "subscription": { "enabled": true }
  }
}
```

Alternatively, set `SENPI_ANTIGRAVITY_ACP_SUBSCRIPTION_ENABLED=true`. Antigravity uses its existing sign-in; switch accounts in the official CLI. Senpi does not select or infer your subscription tier.

Call `antigravity_acp_models` to see what the account can use now. Pass one of the returned model IDs to `antigravity_acp_task`, for example `{ "task": "Rewrite this sentence in the active voice: The map was drawn by Jo.", "model": "gemini-4-neon", "thought_level": "low" }`. Available `thought_level` options vary by model (`antigravity_acp_models` reports the initial default model's control); omit `thought_level` to keep AGY's model-specific default or when a model does not expose one. The list comes from the current ACP session; a model reported on another account or an earlier date might not appear.

Antigravity runs the task through completion. Senpi receives the result as a tool response; it does not add the subscription's models to its provider picker or use the subscription for fallback inference. Google describes the permitted harness and subagent uses in the [Additional Terms](https://antigravity.google/terms/) and [FAQ](https://antigravity.google/docs/faq/).
