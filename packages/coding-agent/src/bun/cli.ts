#!/usr/bin/env node
// Order is load-bearing: the sandbox environment is restored before any module reads it,
// then read-only metadata can answer before provider registration. Normal runs still
// set up process identity and providers before loading the full CLI. First of all, the OSC 7577 token leaves the
// startup environment by an in-place exec, which re-runs everything evaluated before it (senpi#7493).
// The cwd guard comes first, as in `cli.ts`: the internal bootstrap below evaluates modules that read process.cwd(),
// and a deleted working directory must be recovered before any of them runs (senpi#4170).
import "../valid-cwd.ts";
import "../program-resume-startup.ts";
import "./sandbox-env-setup.ts";
// The coordinated-start stub reads its hand-off from the restored environment and releases its filler pipes
// before the private descriptor table is adopted, so no filler release can close an adopted channel (senpi#4602).
import "../modes/rpc/host-startup-beacon.ts";
// The private descriptor table is captured right after that, before anything spawns.
import "../private-fds.ts";
import "../modes/rpc/internal-bootstrap.ts";
import "../windows-power-throttling-startup.ts";
import { dispatchAgentDirectoryCommand } from "../cli/agent-dir-command.ts";
import { dispatchSessionOfPidCommand } from "../cli/session-of-pid-command.ts";
import { dispatchKillGuardCommand } from "../cli/kill-guard-command.ts";

// The compiled binary is the only executable its kill-guard shims can call (senpi#5349): it judges before any
// agent-dir work, provider registration or engine import.
await dispatchKillGuardCommand(process.argv.slice(2));
await dispatchAgentDirectoryCommand(process.argv.slice(2));
await dispatchSessionOfPidCommand(process.argv.slice(2));

// Documented lazy boundary: metadata queries must not register every provider just to choose a store.
await import("./runtime-setup.ts");
await import("../cli-main.ts");
