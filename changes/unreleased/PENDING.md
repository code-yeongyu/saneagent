<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/permission-system/changes.md -->
## 2026-12-08 - a user ask always prompts regardless of later preset layers (senpi#6918)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/permission-system/decide-target.ts`: on the configured (non-preset-bound) path, a matching user `ask` rule decides the action even when a later preset layer (project `permissionPreset`, CLI `--permission-preset`) holds the last match. A tool's `autoApproveAsk` approves only an ask no user rule produced. A stricter preset deny and the full-access no-prompt decision are unchanged.

### Why

- Settings merge global rules before the project and CLI presets, so the preset's wildcard ask became the last match and `autoApproveAsk` approved a call the user's own global `ask` said to confirm, on direct and nested (eval) calls.

### Why an extension could not handle it

- The decision is this builtin extension's own logic.

### Expected merge conflict zones

- LOW: the end of the `!options.presetBound` block in `decideTarget`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- A user's `ask` rule in settings or on the CLI now always prompts, even when a later project or CLI permission preset applies; a tool's `autoApproveAsk` no longer approves it (senpi#6918)
