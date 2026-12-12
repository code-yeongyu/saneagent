# MCP (Model Context Protocol)

senpi ships a built-in MCP client. Servers you configure expose their tools,
resources, and prompts to the agent with context-efficient defaults: a large
catalog costs almost nothing until the model actually needs it.

## Quickstart

1. Add a server to `<agentDir>/mcp.json` (global), `.senpi/mcp.json`
   (project), or import from `.mcp.json` (Claude format, via
   `settings.importConfigs`):

```json
{
  "mcpServers": {
    "docs": {
      "command": "npx",
      "args": ["-y", "@example/docs-mcp"],
      "env": { "DOCS_TOKEN": "${DOCS_TOKEN}" }
    }
  }
}
```

2. Start senpi. Run `/mcp` for the interactive server manager, `/mcp status` for a one-line
   summary, `/mcp add <name> <command...>` to add servers interactively.
3. Servers needing OAuth: `/mcp auth <name>` or `/mcp login <name>` (see [Auth](#auth)).
   From a shell, `senpi mcp add`, `list`, `login` and the rest work without a session
   (see [Shell commands](#shell-commands)).
4. Use it: small catalogs register directly; big ones surface through
   `tool_search` (see [Exposure tiers](#exposure-tiers)).

## Interactive manager

`/mcp` lists servers with their connection state, tool and available resource
counts, exposure mode, and configuration source. Select a server to inspect its
tools, details, or logs; test or reconnect it; or sign in/out when OAuth applies.
The list updates when connections and catalogs change and preserves selection.
Navigation, confirmation, and cancellation use your configured keybindings.

Enable/disable and exposure changes are saved to the selected server's global
or trusted project `mcp.json`. Imported, skill-owned, extension-owned, and
untrusted definitions are read-only in this manager. OAuth actions close the
manager before running the existing authorization flow, keeping its notices
visible. Outside the TUI, `/mcp` reports status through the existing notification
channel; existing subcommands remain available.

## Configuration reference

Top-level shape: `{ "settings": { ... }, "mcpServers": { "<name>": { ... } } }`.

### Server fields (`mcpServers.<name>`)

### `type`
`"stdio" | "http"`. Default: inferred — `http` when `url` is set, else `stdio`.
`"streamable-http"` is accepted as another name for `"http"`.

### `description`
What the server offers, in a sentence. Shown in `/mcp` status.
`"sse"` (the deprecated HTTP+SSE transport) is accepted in the file but not
supported: the entry is listed as `invalid` in `/mcp` with the reason, never
connects, and adds one startup diagnostic, while every other entry in the file
loads. Most such servers also serve Streamable HTTP, usually on the same host at
path `/mcp`; set `type: "http"` with that `url`.

### `protocol`
`"auto" | "legacy" | "2026-07-28"`. Default `"auto"`: senpi first sends
`server/discover` and uses the 2026-07-28 revision when the server answers it,
else the `initialize` handshake. A stdio server that stays silent on the probe
gets `initialize` on the same process; if it then does not answer within
5 seconds (or half the remaining `connectTimeoutMs`), it is restarted once and
initialized without a probe. The detected revision is remembered for the
connection (reconnects skip the probe for a legacy server) and probed again when
the server stops matching it; it is not saved to disk. `"legacy"` never sends
`server/discover` and starts with `initialize`, which is the order pi's `auto`
uses; pick it for a server that breaks on an unknown first request.
`"2026-07-28"` speaks only the modern revision: a server that does not complete
discovery is a connect error naming this setting, and no `initialize` is sent.

Servers see the client as the application name, title and package version
(`clientInfo`) on `initialize` and on every 2026-07-28 request.

### `url`
HTTP(S) endpoint for `type:"http"` servers (Streamable HTTP with SSE fallback).

### `command`
Executable for `type:"stdio"` servers. Never passed through a shell.

### `args`
Argument array for `command`. Default `[]`. An entry may be a
[reference object](#reference-objects).

### `env`
Extra environment variables for the child process. Values support `${VAR}`
expansion from the trusted parent environment. The child does not inherit your
whole environment: it sees only `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`
and `USER` (on Windows, the system path and profile variables) plus `env`,
so pass every variable the server reads through `env`. A value may also be a
[reference object](#reference-objects).

### `cwd`
Working directory for the child process. Default: the session cwd.

### `headers`
Extra HTTP headers for `type:"http"` servers. A value may be a
[reference object](#reference-objects).

### `auth`
`"bearer" | "oauth" | false`. Default: autodetected — `bearerTokenEnv` implies
`bearer`, and an `Authorization` header (any letter case) turns autodetection
off; otherwise a 401 from an HTTP server triggers the OAuth flow, whatever other
headers (a tenant or version header, say) are configured. `false` disables auth
entirely. For an unauthenticated HTTP server, set `auth: false` and let
catalog discovery finish once under that configuration. If `auth` is omitted
and OAuth autodetection applies, senpi does not reuse the on-disk catalog
without an identity derived from a stored grant, even if the server answers unauthenticated
requests.

### `bearerTokenEnv`
Name of the environment variable holding a bearer token (the value itself
never lives in config; literal-looking tokens in config produce a warning).

### `oauth`
OAuth tuning:

- `clientId`: a client registered with the authorization server ahead of time.
  It is always used when set; senpi never registers another client.
- `clientSecret`: that client's secret, for servers that issue one. Requires
  `clientId`. Use a [reference object](#reference-objects) (`{"$env": "NAME"}`
  or `{"$file": "path"}`) or a `${VAR}` string. A literal string loads with a
  warning in your global config; in a project or imported `.mcp.json` the entry
  is `invalid` (listed in `/mcp` with the reason, never connected). The secret is
  sent with `client_secret_basic` when the authorization server lists it (or
  lists no methods), else `client_secret_post`, for the code exchange, refresh
  and `client_credentials`. It is never written to the token store or logs.
- `clientMetadataUrl`: the HTTPS URL of a client ID metadata document. It is
  used only when the authorization server advertises
  `client_id_metadata_document_supported`; otherwise senpi registers a client
  dynamically.
- `clientRegistration`: `"auto"` (default: metadata document when supported,
  else dynamic registration), `"cimd"` (metadata document only; a server
  without support is an error) or `"dcr"` (dynamic registration only). A
  server that supports neither needs `clientId`.
- `clientName`: the `client_name` sent when senpi registers a client
  dynamically (default: the application name), for servers that accept only
  known client names.
- `callbackUrl`: the redirect URI the loopback listener serves, for clients
  registered with a fixed one. It must be `http` on `localhost`, `127.0.0.1`
  or `[::1]`, with any path; without a port the listener uses `callbackPort`
  or a free port. Any other value makes the entry `invalid` when the config
  loads.
- `callbackPort`: fixed listener port (default: a free port).
- `authServerMetadataUrl`: the authorization server metadata document to use
  instead of discovery, for servers whose protected-resource or well-known
  metadata is missing or broken. It must be `https`, or `http` on a loopback
  host; any other value makes the entry `invalid` when the config loads. The document is trusted as configured, its `issuer` must be `https`
  (or loopback) and it must still list `S256`. Changing it requires a new
  sign-in.
- `scopes`, `flow` (`"code"` default, or `"client_credentials"` for headless
  machine-to-machine).

### `enabled`
Default `true`. Disabled servers stay in config but never spawn.

### `lifecycle`
`"lazy"` (default: connect on first use if the cached catalog is fresh;
otherwise start a background connect), `"eager"` (start a background connect
at session start), `"keep-alive"` (eager + a liveness probe every 30s + automatic
reconnect; never idles out). The probe is `ping` on
legacy servers and `server/discover` on MCP 2026-07-28 servers, which have no `ping`; senpi never sends `ping` to a
modern server, and a modern connection is not probed before each call.

### `idleTimeoutMin`
Minutes of zero in-flight calls before a connected server is shut down (its
tools stay registered; the next call reconnects transparently). Default `10`.

### `requestTimeoutMs`
Per-request timeout. Default `60000`. For tool calls, each progress notification
the server sends restarts this timeout, and a call ends after at most ten times
this value in total (600 seconds by default) even while it keeps reporting
progress. Resource reads and prompt requests use the plain timeout.

### `SENPI_MCP_TASK_TIMEOUT_MS` (environment setting)
Maximum task lifetime in milliseconds, separate from `requestTimeoutMs`.
Default `1800000` (30 minutes); set a positive integer up to `2147483647`.
Applies only to tool calls on modern servers advertising the
`io.modelcontextprotocol/tasks` extension. After a task handle arrives, the tool
row stays pending and displays task status until completion, failure, cancellation,
or this cap. Each poll has its own `requestTimeoutMs` timeout and follows the
server's `pollIntervalMs`, never faster than one poll per 250 ms (a hint of `0`
waits 250 ms); absent that hint, polling backs off from 1 to 30 seconds.
Esc sends `tasks/cancel` and ends the call at once, without waiting for the
server to answer it. Reaching the cap also requests cancellation and fails
with an error naming the task ID and this setting. Cancellation is cooperative;
it does not guarantee that the server stops its work. Tasks are not resumed after
a restart. Ordinary non-task calls retain their existing whole-operation deadline.
An invalid value fails every tool call to a server that advertises tasks, including
calls that would not have become tasks, with an error naming this setting.

### `connectTimeoutMs`
Connect + initialize handshake timeout. Default `15000`.

### `startupTimeoutMs`
Accepted for compatibility but ignored. `SENPI_MCP_STARTUP_TIMEOUT_MS` also has
no effect. The first turn does not wait for remote catalog discovery, including
for `"eager"` and `"keep-alive"` servers.

Senpi reads the saved catalog from `<agentDir>/cache/mcp-cache.json`. If its
configuration and credential identity match, its direct tools can be offered
on the first request, including in `--print`. Age alone does not disqualify a
matching catalog: after seven days (or a shorter server-provided TTL), senpi
refreshes it in the background. Without a matching catalog, tools become
available once live discovery completes.

### `includeTools`
Glob allowlist (`*` wildcards) over server-side tool names. Default: all.

### `excludeTools`
Glob denylist applied after `includeTools`.

### `directTools`
`true` = every filtered tool active immediately; or an array of names/globs
that stay active while the rest goes behind `tool_search`. Default: none.

### `exposure`
`"auto"` (default), `"direct"`, `"search"`, or `"proxy"`. See
[Exposure tiers](#exposure-tiers). `auto` never selects `proxy`.

### `logLevel`
RFC-5424 level (`debug`…`emergency`) for the server's `notifications/message`
log stream. Default `"info"`. Messages below the level are not recorded
(rate-capped at 10/s). When the server declares the `logging` capability, senpi
also asks it for this level: legacy connections send `logging/setLevel` once
after each connect, and 2026-07-28 connections carry it in every request's
`_meta` (`io.modelcontextprotocol/logLevel`). On 2026-07-28 connections a
server log sent during an operation that carries a private form answer is
replaced by a fixed notice; other server logs keep their level and text.

### Tool names
Server tools register as `<toolPrefix>_<server>_<tool>`, with every character
outside `A-Z a-z 0-9 _ -` replaced by `_`. A name longer than 64 characters
keeps its first 55 characters and ends with `_` plus 8 hex characters of a hash
of the server and tool names, so every name stays inside the provider tool-name
rules. Names that fit are never changed. A tool registered earlier under a
shortened name containing `...` keeps its promotions from session history and
its exact-name permission rules; a call under the old name is told the new one.
`includeTools`, `excludeTools` and `directTools` match server-side tool names
and are unaffected.

### Reference objects

A `headers`, `env` or `args` value can point at a secret instead of holding
it. A reference object takes the place of the whole string:

```jsonc
{ "$file": "~/.creds/token" }                              // absolute, ~/ (home), or relative to this mcp.json
{ "$env": "TOKEN" }                                        // a valid variable name
{ "$concat": ["Bearer ", { "$file": "~/.creds/token" }] }  // strings plus $file/$env, one level only
```

- **Where.** Only `headers.*`, `env.*`, `args[]` and `oauth.clientSecret`.
  `url`, `command`, `cwd` and the other `oauth` fields refuse them, and text such as `"Bearer {file:~/k}"` inside a
  string stays literal. Put secrets in `env.*` or `headers`, not `args[]`:
  resolved arguments are visible in the server's process list.
- **Redaction.** Every resolved value is treated as sensitive for the process
  lifetime, including rotated values and non-secret values such as paths.
  These values are redacted from outbound text, including tool results,
  logs and status. Values shorter than four characters are not redacted.
  In structured data, only string values are redacted; keys, numbers,
  booleans, null and array/object shape stay intact. A protocol field keeps
  its value only when the value exactly matches a fixed list: a content-block
  or schema `type`, a common media type in `mimeType` (for example
  `image/png`), a schema `format`, `jsonrpc: "2.0"`, a `role` of `user` or
  `assistant`, or a published JSON Schema draft URL in `$schema`. Anything
  else in those fields, including an unlisted media type, is redacted like
  any other string.
- **Who.** A reference is read exactly where `${VAR}` would expand: your own
  `mcp.json`, a trusted project's `mcp.json` and imported `.mcp.json`, and
  stdio servers of skills you own. A remote skill server, a skill of an
  untrusted project and a server an extension declares refuse it before
  anything is read: the server is skipped with a message naming the field.
  An untrusted project's own `mcp.json` stays inert until you trust the
  project, as it does today.
- **When.** Each connection, reconnects included, reads the current value, so
  a rotated file is picked up without restarting senpi. Contents are never
  cached.
- **Files.** A regular file owned by you or root, at most 64 KiB of UTF-8 text
  (surrounding whitespace is trimmed), not writable by group or others, with
  no directory above it writable by another user (a sticky directory passes
  only for an entry you or root own). A file other users can read still works,
  with a one-time warning. On Windows the owner, mode and ancestor checks are
  skipped (ACLs are not inspected); the type, size and UTF-8 checks still run.
- **Variables.** `$env` reads the session environment. The value is used as
  plain text and never re-scanned: a variable whose value looks like
  `{file:...}` is not followed, and senpi warns once, naming the variable but
  never its value.
- **Failures.** A missing, empty, unreadable, non-regular, oversized or
  non-UTF-8 file, or an unset or empty variable, is a named error such as
  `mcpServers.docs.headers.Authorization: configuration reference missing`.
  Only that server stops; the others keep working, and no partial value is
  ever sent.

Differences from OpenCode: references are JSON objects rather than
`{file:...}`/`{env:...}` text, an environment variable's value is never
re-scanned for another reference, and URL fields take no references.

Tools that write these objects for you, such as `omo setup`, should first
check that the installed engine reads them: its `package.json` declares
`"senpiCapabilities": { "configReferenceObjects": 1 }` (or a higher number).
An older engine lacks the field and may pass an object through without
validating it.

### Settings fields (`settings`)

### `toolPrefix`
Prefix for registered tool names (`<prefix>_<server>_<tool>`). Default `"mcp"`.

### `searchThreshold`
Filtered-tool count above which `auto` switches a server to search mode.
Default `10`.

### `outputGuard`
Caps on tool/resource output: `maxBytes` (default 51200), `maxLines`
(default 2000), `maxTokens`. Oversized output is truncated with a notice and
the full artifact is written to disk.

### `importConfigs`
`["claude"]` imports `.mcp.json` (Claude Code format) from the project root.
Imported servers require project trust.

### `oauthCallbackUrl`
Override the OAuth loopback callback URL (e.g. behind port forwarding). No local
listener is opened; sign-in completes only with `/mcp auth-complete`. For a
per-server loopback redirect, use `oauth.callbackUrl` instead.

### `stubSwap`
Opt-in prompt-cache mitigation for search mode: every inactive tool registers
as a 30-70-token stub so the tools array stays length-stable; activation swaps
the stub for the full schema in place. Default `false`.

### `nativeToolSearch`
`"auto"` (default) | `true` | `false`. On Anthropic models, defers inactive
MCP tools to the provider's native tool-search; any 400 falls back to the
local `tool_search` for the session.

## Exposure tiers

> **Note:** `tool_search` is a shared catalog tool that covers both MCP servers and native extension tools. When filtering searches, the legacy MCP `server` parameter is mapped to the shared `group` parameter.

| Tier | When | Cost profile |
|---|---|---|
| direct | `exposure:"direct"`, `directTools:true`, or `auto` at/below `searchThreshold` | Every tool schema on every request |
| search (Tier-B) | `exposure:"search"` or `auto` above the threshold | Full catalog registered; local deferral omits inactive schemas until their tools are loaded or called. Stub and native search modes can declare tools earlier. |
| proxy (Tier-C) | `exposure:"proxy"` only — never `auto` | One `mcp_<server>` gateway tool (`search`/`describe`/`call` with JSON-string args); cheapest, but no provider-side argument validation |

Searching only lists matches. To expose one result as a callable tool on the next model request,
call `tool_search` again with `query` set to its exact registered name and `load: true`.
Other matches stay deferred. A provider that can emit an undeclared tool call can still invoke
a deferred tool directly by name.

Skills can carry MCP servers too — see
[Skill-carried MCP servers](#skill-carried-mcp-servers).

### Server sources

Servers are merged from these sources, in precedence order:

- `global` — `<agentDir>/mcp.json`
- `claude` — imported `.mcp.json` (requires project trust)
- `project` — `.senpi/mcp.json` (requires project trust)
- `extension` — declared by an extension via `pi.registerMcpServer()` during
  factory load (see [extensions.md](extensions.md#piregistermcpservername-config))
- `skill` — declared in a skill's `mcp.json` sidecar or SKILL.md frontmatter

A name collision resolves as follows: trusted user config (including an
`enabled: false` entry) wins over extension declarations; an extension
declaration replaces an untrusted placeholder and records a diagnostic.
Extension-declared servers use bare names (no prefix).

A project (or imported) entry with a `command`, `url` or `type` replaces the
global entry of the same name. An entry with none of them overrides the global
server instead and may set only `enabled`, `exposure`, `directTools`,
`includeTools` and `excludeTools`; everything else, credentials included, stays
as the global entry defines it. For example, this switches a global server on
in one project:

```json
{ "mcpServers": { "internal-tools": { "enabled": true } } }
```

An override that sets any other field, or names a server no other file defines,
is ignored with a diagnostic.

### Invalid entries and unknown fields

Each server entry is checked on its own. An entry with a known field of the
wrong type, a missing `command`/`url`, or an `env`/`headers` value starting
with `!` is marked `invalid`: it never connects, `/mcp` and `senpi mcp list`
show why, and the other servers load. Unknown fields (keys other MCP clients
use, such as `autoApprove`) are ignored with a diagnostic, and so are unknown
or invalid `settings` values, which fall back to their defaults. Only a file
that is not JSON, or whose top level, `settings` or `mcpServers` is not an
object, fails as a whole. Diagnostics name the field and the reason, never the
value.

senpi never runs a command from config. A whole `env` or `headers` value that
starts with `!` (which pi would run, for example
`"Authorization": "!echo Bearer $(gh auth token)"`) makes that entry invalid;
use `${VAR}` or a [reference object](#reference-objects) instead. Everywhere
else `!` and `$(` are plain characters: an argument `"echo $(date)"` is passed
as written.

### Using a pi `mcp.json`

pi's server keys are read and mapped to senpi's fields when the config loads.
senpi's own names are what `/mcp add` and `senpi mcp add` write.

| pi key | senpi result |
|---|---|
| `timeout` (seconds) | `requestTimeoutMs = timeout * 1000`; ignored with a diagnostic when `requestTimeoutMs` is also set |
| `description` | `description` |
| `protocol: "auto" \| "2026-07-28"` | `protocol` |
| `type: "streamable-http"` | `type: "http"` |
| `oauth.scope` (space-separated) | `oauth.scopes`; when both are set, `scopes` wins with a diagnostic |
| `oauth.clientSecret`, `callbackUrl`, `authServerMetadataUrl`, `clientRegistration`, `clientName` | the same `oauth` fields |
| `exposure: "deferred"` | `exposure: "search"` |
| `exposure: "codemode"` or `"hidden"`, `toolExposure`, `auth: { provider }` | no equivalent: ignored with a diagnostic (default exposure; no provider-token sign-in) |

### Defaults and how they differ from pi

| Default | senpi | pi | Change it with |
|---|---|---|---|
| Request timeout | `requestTimeoutMs` default (see above) | 60 s, reset by progress | `requestTimeoutMs` |
| Startup | the first turn uses matching cached tools without waiting for remote discovery | every server connects in the background; the first prompt waits up to 10 s for direct tools | `lifecycle` controls when a connection starts, not whether the first turn waits |
| Idle shutdown | 10 minutes without calls | none | `idleTimeoutMin`, `lifecycle: "keep-alive"` |
| Connect timeout | 15 s | not configurable | `connectTimeoutMs` |
| Output cap | 50 KB / 2,000 lines, the rest in a spill file | 20 KB, middle truncated | `settings.outputGuard` |

### Tools added while a session runs

When a server announces a changed tool list, removed tools are dropped and a
late call to one fails cleanly. Added tools are registered inactive: they
become callable through `tool_search`, by listing them in `directTools`, or at
the next session start. This keeps a server from putting new tools in front of
the model mid-session without a step from you.

## Skill-carried MCP servers

A skill can bundle the MCP servers it needs, so the workflow and its tools
travel as one package. Skill-declared servers register lazily with **zero
active tools** — they cost no prompt tokens until the skill loads. Loading the
skill (a `/skill:<name>` command, or the model reading its SKILL.md) reveals
the tools matching its `includeTools` globs for the rest of the session.

Two declaration forms exist; the sidecar wins when both are present.

**`mcp.json` sidecar** (Amp-compatible) next to SKILL.md. Servers accept the
same fields as [`mcpServers.<name>`](#server-fields-mcpserversname), plus
`includeTools`:

```json
{
  "mcpServers": {
    "exa": {
      "command": "npx",
      "args": ["-y", "exa-mcp-server"],
      "env": { "EXA_API_KEY": "${EXA_API_KEY}" },
      "includeTools": ["web_search*"]
    }
  }
}
```

The `mcpServers` wrapper is optional — a bare server-name map works too.
When you installed the skill, `${EXA_API_KEY}` expands from your environment
exactly as it would in your own `mcp.json`; see
[Environment variables in skill servers](#environment-variables-in-skill-servers).

**Frontmatter `mcp:` block** in SKILL.md:

````markdown
---
name: exa-search
description: Web search via Exa. Use for finding current documentation.
mcp:
  exa:
    command: npx
    args: ["-y", "exa-mcp-server"]
    env:
      EXA_API_KEY: ${EXA_API_KEY}
    includeTools: ["web_search*"]
---
````

Semantics:

- `includeTools` is a glob allowlist (`*` wildcards) over server-side tool
  names; default `["*"]` (every tool). Skill servers are forced into search
  mode with no `directTools`, so nothing is active before the skill loads
  regardless of any declared `exposure`.
- Several skills declaring the same server name: the first configuration
  wins; `includeTools` union-merges across the declaring skills, and loading
  any one of them reveals the merged matches.
- A name collision with a configured server resolves in favor of your config,
  so a skill never overrides a server you already trust.
- An unreadable sidecar or frontmatter `mcp:` block is skipped with a
  warning; the skill itself still loads.
- There is no unload signal: tools revealed by a skill stay active until the
  session ends.

### Environment variables in skill servers

`${VAR}` expansion follows the trust of the skill that declares the server,
the same line senpi draws for `mcp.json` files:

- **Skills you own** (your user skills directory, packages you installed, and
  the skills of a project you trusted): stdio `command`, `args`, `env` and
  `cwd` expand exactly like your own `mcp.json`, including `${VAR:-default}`
  and the refusal of command values (a server whose `env` or `headers` value
  starts with `!` is skipped with a warning).
- **Skills of an untrusted project, without a grant**: nothing expands. The placeholder stays
  literal and senpi warns once, naming the skill and the variable; trust the
  project or declare the server in your own `mcp.json` to expand it. A cloned
  repository must not be able to hand `AWS_SECRET_ACCESS_KEY` to a command it
  chose.
- **Remote servers from any skill, without a project declaration grant**: `url` and `headers` never expand, and
  `bearerTokenEnv` is ignored, so no `Authorization` header is sent. Expanding
  them would send your secrets to a server the skill picked. senpi warns once
  per server; declare the server in your own `mcp.json`, where variables and
  `bearerTokenEnv` keep working.

Project-provenance skills also have a declaration-scoped environment policy.
Their child environment is assembled in this order, with later values winning:
the finite safe ambient base (paths, home, temp, listed locale and platform
variables, and CA paths), ambient names granted to this declaration,
explicit `McpSessionOptions.env`, then declared `env` values. Proxies and
unlisted locale names require grants. Ambient npm/yarn/pnpm metadata stays
excluded; explicit and declared values are not removed.
User-provenance skills keep the existing SDK defaults and merge behavior.

When a project declaration references a withheld name, the TUI or an RPC client
advertising `grant_select` offers **Grant and save permanently** and **Start
without them**. A grant re-resolves only those `${VAR}` references and restores
that declaration's `bearerTokenEnv`, including remote declarations. Other
references retain the trust rules above. Cancel, disconnect, the second choice
and the 120-second deadline save nothing. Headless and question-only clients
start with the filtered environment and a names-only warning.

Grants are stored in `<configured-agent-dir>/mcp-env-grants.json`. The exported
`@code-yeongyu/senpi/mcp-env-grants` module accepts the resolved config directory;
without an explicit directory its resolver defaults to
`$XDG_CONFIG_HOME/omo/mcp-env-grants.json` or `~/.config/omo/mcp-env-grants.json`.
The shared schema is `{version:1,generation,grants}`, where each SHA-256
declaration key maps to `{label:{project,skill,server},names}`. It stores names,
never values. Identity covers canonical source path, source kind, project root,
server name, the complete raw declaration and canonical session cwd.
Changing a declaration requires a new grant; rotating an ambient value does not.

Writes lock, merge, fsync and atomically rename the file. Live native hosts watch
the directory and reconcile at least every five seconds. Changed grant sets
invalidate existing transports, including shared children. Invalid reads,
counter rollback, uncertain replacement and skipped generations conservatively
invalidate live project connections; subsequent materialization reads current
grants again. The store keeps no change history.

[Reference objects](#reference-objects) follow the same line: the stdio
servers of skills you own may use them. A project skill's server (trusted or
not) and every remote skill server are skipped when they declare one, because
the project environment policy below expands only plain `${VAR}` strings. The refusal follows the
skill's recorded provenance; a skill loaded without one keeps the trust rules
above.

## Resources and prompts

MCP 2026-07-28 tool schemas use JSON Schema 2020-12 by default. A `$schema`
declaring 2020-12, 2019-09, draft-07 or draft-06 is supported, each validated
by that dialect's engine; any other dialect produces
`MCP_SCHEMA_UNSUPPORTED_DIALECT`. Tool discovery, the disk cache, and MCP
exposure retain the full schema, including `$defs`, `$ref` siblings, and
`additionalProperties`. Boolean roots use an equivalent `allOf` container
at the object-shaped model-tool API boundary.

On legacy connections, local `$ref`s (`#`, `#/...`, `#anchor`) and their
`$defs` are passed to the model unchanged, recursion included. A tool whose
schema has an external `$ref` or one that does not resolve is not offered
(`MCP_SCHEMA_UNRESOLVED_REF`).

A tool whose schema cannot be offered is left out on its own; its siblings
stay. Each skipped tool is written once to the server's MCP log with its code,
and `/mcp` status lists it as `skipped=<tool>,...`.

A modern list result's `ttlMs` is honoured on access, never by polling: when
the tools list is read at turn start, resources by `mcp_list_resources`, or
prompts when their commands are listed after the TTL has passed, senpi refreshes
that list once through the list-changed path (at most once per second per
server). A cached catalog whose TTL has run out is refreshed at startup.
`cacheScope` is recorded but has no effect: the catalog cache is already keyed
by credential identity.

When a result carries `structuredContent`, its JSON is added for the model only
if no text block already holds the same value (servers are asked to mirror it as
text), so mirrored data is not sent twice.

Modern structured results may be any JSON value, including `null`, `false`,
and `0`. Successful results with an `outputSchema` must contain conforming
`structuredContent`; execution-error results are exempt. Validation never
coerces values, inserts defaults, removes properties, or fetches references
from the network. Unresolved references are rejected. Schemas are bounded
to 64 nesting levels and 16,384 JSON nodes; `format` is an annotation.

Object-only model providers may require a lossy schema adaptation in the AI
provider layer. That wire adaptation does not change MCP's source schema
or the arguments sent to the server: modern calls validate the model's
arguments without coercion. Legacy connections retain the SDK's existing
schema validation and compatibility conversion.

- `mcp_list_resources` / `mcp_read_resource` register automatically when a
  connected server lists resources.
- `mcp_list_resource_templates` registers when a connected server lists
  resource templates. It shows each template's `uriTemplate` (for example
  `file:///{path}`); fill in the variables and read the URI with
  `mcp_read_resource`.
- pi's resource tools map to these names: `list_mcp_resources` is
  `mcp_list_resources`, `list_mcp_resource_templates` is
  `mcp_list_resource_templates`, and `read_mcp_resource` is `mcp_read_resource`.
  senpi registers no aliases, so allow-lists written for pi need the senpi names.
- Mention `@mcp:<server>/<uri>` in your prompt to inline a resource's content
  into the message; unknown or failing mentions are left untouched with a
  notice.
- No resource subscription is opened at connect. Reading a resource (through
  `mcp_read_resource` or a mention) subscribes to it when the server supports
  subscriptions, up to 100 per connection (least recently read dropped first).
  A `resources/updated` for it adds `[updated]` to its `mcp_list_resources`
  line until the next read; it does not re-list tools, prompts or resources.
  The set is cleared when the last session releases the connection and
  restored after a reconnect. On 2026-07-28 connections the subscription
  stream reopens after the server ends it (backoff from 1 s, doubling, capped
  at 30 s).
- Every server prompt registers as `/mcp:<server>:<prompt>`; invoking it
  collects the prompt's arguments and drops the rendered text into the editor.
  Arguments can be typed inline in declared order, separated by spaces, with
  double quotes around values that contain spaces; any argument not typed is
  asked for in a dialog. When the server declares `completions`, Tab offers the
  server's suggestions for the argument under the cursor (`completion/complete`,
  2 s limit, at most 100 values).
- Non-text prompt content is rendered as text: an embedded text resource as
  `[resource <uri>]` followed by its text, a resource link as `<name>: <uri>`,
  and binary resources, images and audio as a short placeholder with the MIME
  type and size. Base64 data never enters the editor.
- Legacy servers may ask form questions mid-call through the existing terminal
  or RPC dialog channel. Legacy and modern forms use the same dialog: every
  prompt starts with `MCP server: <name>` (the configured server name), the
  first step offers Continue, Decline and Cancel, and a review step offers
  Submit, Edit field, Decline and Cancel. Defaults, titled choices (`oneOf`,
  `enum` with `enumNames`), multi-select arrays, and length, range and format
  rules are honoured; an answer that breaks a rule is asked again and never sent.
  A schema the dialog cannot show faithfully fails the request instead of being
  shown as plain text.
- URL mode: where a terminal or RPC dialog can answer, senpi declares
  `elicitation: { form: {}, url: {} }` and accepts URL requests in both eras
  (2026-07-28 `input_required` URL inputs, 2025-11-25 `elicitation/create` with
  `mode: "url"`, and the 2025-11-25 `-32042` URL-required tool error). Only
  `https` URLs, or `http` on `localhost`/`127.0.0.1`/`[::1]`, without user info
  and at most 2,048 characters, are offered; others are refused before any
  dialog. The dialog shows the server, its message, the full URL and its host,
  and offers Open, Decline and Cancel. Nothing is opened before Open; Open
  starts the system browser and answers accept. senpi never fetches the URL and
  never shows it to the model. After a `-32042` error the model is told to retry
  the tool once the user finishes; there is no automatic retry. Forms routed to
  a private RPC form presenter declare form mode only.
- On MCP 2026-07-28 connections, `tools/call`, `resources/read`, and `prompts/get`
  can return `input_required`. Senpi collects form input privately in the
  originating terminal session, lets you review and edit it, and continues the
  operation with a new request ID. Only the final result reaches the model or editor.
  Continue does not submit a form: even empty forms require Submit. Decline is
  an explicit human refusal; dismissal of a presented form is Cancel.
- RPC, print, and other runs without an originating terminal presenter do not
  advertise modern elicitation. An unsolicited input request terminates the
  operation locally without fabricating an answer or retrying incomplete input.
  State-only continuations need no human and remain supported.
- Each operation allows eight input rounds and five minutes of total consent
  time, including queueing. The overall deadline also includes network time
  and cannot be extended by progress. Caller cancellation, session closure,
  or observed authorization invalidation dismisses pending input without a retry.
  Authorization uses the same observed-revocation boundary as ordinary MCP
  requests. Unsupported client features terminate locally.
- Continuation state and drafts are not persisted or resumed after restart.
  MRTR does not enable the Tasks extension.
- Errors from a 2026-07-28 server reach the model with the server's code and
  message (printable, at most 500 characters, configured secrets redacted;
  `error.data` is never shown), and HTTP failures name their status. Once an
  operation has sent a form answer, server error text, progress text and log
  text for the rest of that operation are suppressed, because they could echo
  the answer.
- A `discover` result without `serverInfo` is accepted; the server's identity is
  then reported as empty, never as the configured server name.
- A header-mirrored (`x-mcp-header`) argument that is `null` or absent sends no
  `Mcp-Param-*` header. When a server answers a tool call with `HeaderMismatch`
  (-32020) before any input round, senpi lists tools again once and resends the
  call once.

## Auth

- **Bearer**: set `bearerTokenEnv` (recommended) or an `Authorization` header.
- **OAuth (interactive)**: `/mcp auth <name>` (or `/mcp login <name>`, the
  same command) opens the browser for the
  authorization-code + PKCE flow after the loopback callback is ready. The
  complete authorization URL stays in the transcript if the browser cannot
  open, so you can open it manually. Tokens persist under `<agentDir>` with
  `0600` permissions and refresh automatically (single-flight across
  processes, also when a server answers 401). A token is refreshed a tenth of
  its lifetime before it expires (at most one minute; 30 s for tokens saved by
  older versions). A refused refresh token signs you out but keeps the
  registered client; a refused client is registered again at the next sign-in;
  any other refusal asks for `/mcp auth` and shows the server's error. Every
  request to the authorization server gives up after 15 s.
- The loopback callback ignores answers that do not carry the sign-in's state
  (the sign-in keeps waiting). When you refuse the sign-in in the browser, the
  server's `error` and `error_description` are shown. The code is always
  redeemed at the authorization server the sign-in started with.
- **OAuth (headless)**: `flow:"client_credentials"` for machine-to-machine, or
  `/mcp auth-start <name>` to obtain an authorization URL. Its redirect URI is
  a real loopback listener: a browser on this machine completes the sign-in on
  its own; from another browser/machine, paste the final redirect URL with
  `/mcp auth-complete <name> <redirect-url>` in the same session, which closes
  the listener. An unused listener closes after 5 minutes.
- **Discovery**: sign-in follows the `resource_metadata` URL of the server's
  `401` challenge (seen while connecting, or asked for with one unauthenticated
  request when nothing is recorded), then the well-known metadata URLs;
  `oauth.authServerMetadataUrl` replaces all of these lookups. A
  server whose metadata names another resource (another origin, or a path that
  does not contain the server's) is refused before any token is requested.
  The metadata's `resource` is sent exactly as written.
- **Scopes**: sign-in requests `oauth.scopes` when set (together with the
  challenge's `scope`, if any), else the challenge's `scope`, else the
  server's `scopes_supported`, else no scope. When a scope is sent and the
  authorization server lists `offline_access`, it is added so the server
  issues a refresh token. When a tool call is refused with
  `403 insufficient_scope`, the server is marked as needing sign-in and the
  next `/mcp auth <name>` asks for the granted scopes plus the missing ones
  (`client_credentials` servers re-run the grant instead).
- A refresh that cannot reach the server's metadata keeps the sign-in and
  retries on next use; tokens are discarded only when the server names another
  authorization server.
- `/mcp logout <name>` clears stored tokens.
- From a shell, `senpi mcp login <name>` runs the same flow without a session:
  it prints the authorization URL, opens the browser and waits for the
  callback (`--timeout <seconds>`, default 300).
- Sign-ins are stored per server, in
  `<agentDir>/mcp-auth/<hash of the server name and URL>/tokens.json` (directory
  `0700`, file `0600`, one cross-process lock per server). They are not shared
  with pi: each client registers its own OAuth client, and a refresh token
  belongs to the client that obtained it. Sign in once in each.

## Shell commands

`senpi mcp` manages servers without starting a session. It does not load
extensions.

| Command | What it does | Exit code |
|---|---|---|
| `senpi mcp add <name> [options] -- <command> [args...]` | Adds a stdio server to `<agentDir>/mcp.json` (`-l`/`--local`: `.senpi/mcp.json`). Options: `--env KEY=VALUE` (repeatable), `--cwd <dir>`. | 0 written; 1 usage error, invalid entry, or the name already exists |
| `senpi mcp add <name> [options] --url <url>` | Adds an HTTP server. Options: `--header KEY=VALUE` (repeatable), `--bearer-token-env-var <NAME>`, `--oauth-client-id <id>`, `--oauth-client-secret-env <NAME>`, `--oauth-callback-port <port>`, `--oauth-client-name <name>`, `--oauth-client-registration <auto\|dcr\|cimd>`. | same |
| `senpi mcp remove <name> [-l]` | Removes the entry. | 0 removed; 1 not found |
| `senpi mcp list [--json]` | Connects every enabled server and prints its state, tools and errors. `--json` prints `{ "servers": [{ name, source, enabled, state, transport, tools, error? }], "errors": [...] }`. A project config is read only for a project you trusted. | 1 when an entry is invalid or an enabled server did not connect |
| `senpi mcp login <name> [-l] [--timeout <seconds>]` | Signs in (see [Auth](#auth)). | 0 signed in; 1 timeout, refusal or not an OAuth server |
| `senpi mcp logout <name> [-l]` | Clears the stored sign-in. | 0; 1 unknown server |

Both `add` forms also take `--exposure <auto|direct|search|proxy>` and
`--description <text>`. Every entry is checked before anything is written; other
entries and unknown keys in the file are kept. `--` ends option parsing, so a
server command's own flags pass through. There is no option that takes a
client secret on the command line, which would leave it in shell history and
in the file: `--oauth-client-secret-env <NAME>` writes
`"clientSecret": { "$env": "NAME" }` instead.

## Troubleshooting

| Symptom (`/mcp status`) | Meaning | Fix |
|---|---|---|
| `needs_auth` | 401 and no usable token | `/mcp auth <name>` |
| `suspended` | reconnect circuit breaker opened (5 failures/30s) | fix the server, then `/mcp reconnect <name>` |
| `degraded` | transient failure; auto-reconnect with backoff is running | wait, or `/mcp reconnect <name>` |
| tools missing | server filtered/disabled, or hidden behind search | check `includeTools`/`excludeTools`, ask the model to `tool_search` |
| child exits at spawn (EOF) | bad `command`/`args`/`env` | `/mcp logs <name>` shows the captured stderr |
| `s256_unsupported` | the authorization server's metadata does not list `S256` in `code_challenge_methods_supported`. senpi refuses to authorize without PKCE, as the MCP spec requires (stricter than pi) | fix the server metadata |
| `issuer mismatch` (listed vs document) | the `issuer` in the authorization server's metadata is not character-for-character the URL the MCP server lists, a single trailing slash included; the MCP spec requires them to be identical | fix the server's protected-resource metadata or its `issuer` |
| direct tools missing on the first request | no matching local catalog and live discovery is still running | let discovery finish to warm the cache for the next run; use `auth: false` for an unauthenticated HTTP server |
| slow first call | lazy server connects on demand | use `lifecycle: "eager"` or `"keep-alive"` to start the connection earlier |

### How connections ride out failures

- **Transient HTTP failures.** A request that fails before the server could
  have run it (connection refused, DNS failure, HTTP 408, 429 or 503) is sent
  up to twice more, after about 0.25 s and 1 s, or after the server's
  `Retry-After` when that is 10 seconds or less. Listing, reading and other
  read-only requests are also retried after HTTP 500, 502, 504 or a dropped
  connection. A tool call is never sent a second time once it may have reached
  the server, and neither is a tool call that timed out.
- **Notification stream.** On HTTP servers that keep a notification stream
  open, senpi reopens it up to five times with growing pauses. If it still
  cannot, the server shows as `degraded` and the automatic reconnect opens a
  fresh connection.
- **Busy servers.** Before a tool call on a connection that has been quiet for
  30 seconds, senpi checks that the server answers. It skips that check while
  another request is running on the connection, and a server that does not
  answer it in 2 seconds still gets the call; only a closed connection makes
  senpi reconnect.
- **Stopping stdio servers.** When senpi disconnects a stdio server (reload,
  reconnect, idle shutdown), it closes the server's input and gives it 2
  seconds to exit, then sends SIGTERM to the server and its child processes,
  and SIGKILL 2 seconds later. On Windows the whole process tree is ended with
  `taskkill`. When senpi itself quits, these waits are 0.1 and 0.4 seconds.

## Security notes

- Config values never pass through a shell; `${VAR}` expansion only reads the
  trusted parent environment, and only for trusted sources: your own and a
  trusted project's config, and stdio servers of skills you own. Skill remote
  servers only expand variables or send `bearerTokenEnv` after a project declaration grant (see
  [Environment variables in skill servers](#environment-variables-in-skill-servers)).
- Project-level and imported configs require project trust before servers
  spawn; untrusted entries are listed but inert.
- Tokens are stored `0600` and never logged; server log streams and tool
  output are redacted by the same secret scrubber as the rest of senpi and
  capped by `outputGuard`.
- Every value a [reference object](#reference-objects) resolves to, rotated
  ones included, is removed (raw and URL-encoded) from MCP logs, the catalog
  cache, server status, RPC snapshots, diagnostics and `/mcp` errors, as well
  as tool and resource results, progress and spill files. Model-facing results
  are sanitized too: provider requests leave the process. Values
  sent back to a server, such as a resource URI it listed, keep their exact
  bytes.
- Config and catalog identities are HMAC-SHA-256 under a private
  per-installation key, `config-identity.key` in the agent directory, created
  once with mode `0600` and never replaced. Without a valid key, nothing keyed
  is persisted.

## Disabling MCP entirely

Add the builtin to your settings' disabled list — no other configuration is
needed:

```json
{ "disabledBuiltinExtensions": ["mcp"] }
```
