<!-- changes-log: packages/coding-agent/src/utils/changes.md -->
## 2026-11-30 - bundled bun shims are owner-only inside the agent dir

### What changed

- `packages/coding-agent/src/utils/bundled-bun.ts`: the shim directories are created 0700 (an existing one is narrowed off the session path), the `bun`/`bunx` shims are written 0700 and the `.generation` record 0600, explicitly and whatever the umask.

### Why

- The shims live inside the agent dir, which keeps its files private; they were written 0755 explicitly, so a Dori's profile showed group- and other-readable files.

### Why an extension could not handle it

- The shims are written by the engine's own shell setup.

### Expected merge conflict zones

- LOW: `writeIfChanged` and `materialize` in `bundled-bun.ts`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- The bundled `bun`/`bunx` shims, their directories and the generation record inside the agent dir are owner-only
