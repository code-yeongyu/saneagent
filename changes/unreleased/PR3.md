<!-- changes-log: .github/changes.md -->
## 2026-11-29 - CI runs the Windows suites on two shared-setup runners (part of #7700)

### What changed

- `.github/workflows/ci.yml`: ten Windows-only jobs become two. `windows-combined` (no build) runs the former `hooks-trust-storage-windows`, `tui-mouse-windows`, `claude-executable-windows`, `bash-grandchild-console-windows` and `terminal-cross-os` suites. `windows-combined-build` runs the former `tool-child-windows`, `schedule-windows`, `compiled-extensions-windows`, `inspector-handoff` and `rpc-windows` suites after one `npm run build`, with RPC last. Each job checks out, sets up Node and Bun, and installs once. Every suite command, working directory, shell, env and executed check moves unchanged. Each former job keeps its own temp snapshot/check pair. Each suite step runs unless the install or its own snapshot failed or the run was cancelled, so one failing suite no longer skips the next. Each former job's cap becomes its suite step timeouts. Where a job had several suites, the cap is split in whole minutes by measured duration, and those steps still add up to it. Each job cap is the sum of its step caps plus 10 minutes. `socket-secret-native-windows` (Rust only) and `python-kernel-windows` (setup-python with a frozen bun install, no npm) keep their own runners. `webview-kernel` is unchanged. The `Check and test` fan-in and its summary list the new jobs.
- `scripts/ci-platform-scope.mjs`: `PLATFORM_JOBS` names the two new jobs instead of the ten removed ones.

### Why

- Each former job spent 40-110 s of its 57-410 s in checkout, Node/Bun setup, `npm ci` and `npm run build` on a scarce hosted Windows runner (senpi#7700). `macos-combined` already combines the macOS legs this way (senpi#3130, #7192).

### Why an extension could not handle it

- This is CI configuration; no extension runs in it.

### Expected merge conflict zones

- MEDIUM: the Windows job blocks of `ci.yml` between `grep-native-contract` and `socket-secret-native-windows`, the removed `rpc-windows` through `bash-grandchild-console-windows` blocks before `webview-kernel`, the removed `terminal-cross-os` and `inspector-handoff` blocks at the end of the file, and the `check-and-test` needs list and summary.
- LOW: `PLATFORM_JOBS` in `scripts/ci-platform-scope.mjs`.
