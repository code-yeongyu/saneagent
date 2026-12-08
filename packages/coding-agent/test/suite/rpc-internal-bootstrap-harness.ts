import { spawn } from "node:child_process";
import { fstatSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { armHostWatchdog } from "../../src/modes/rpc/host-watchdog.ts";

const KEY_FD = 5;
const fs = createRequire(import.meta.url)("node:fs");
const open = fs.openSync;
const close = fs.closeSync;
if (process.argv[2] === "fail-reopen") {
	fs.openSync = (path: string, ...args: unknown[]) => {
		if (path === `/dev/fd/${KEY_FD}`) throw Object.assign(new Error("unavailable"), { code: process.argv[3] });
		return open(path, ...args);
	};
	syncBuiltinESMExports();
}
// senpi#4839: the moment the bootstrap closes a descriptor, another open takes the lowest free one, as a thread-pool
// open or a runtime's own file access can. Startup must not depend on getting any descriptor back.
if (process.argv[2] === "compete-open") {
	fs.closeSync = (fd: number) => {
		close(fd);
		fs.closeSync = close;
		syncBuiltinESMExports();
		open("/dev/null", "r");
	};
	syncBuiltinESMExports();
}
const stdinBefore = fstatSync(0);
const keyPipe = fstatSync(KEY_FD);
// A runtime opens descriptors of its own at startup, so the probe compares identity, not whether the number is open.
const inheritsKeyPipeProbe = `try { const s = require("node:fs").fstatSync(${KEY_FD}); process.exit(s.dev === ${keyPipe.dev} && s.ino === ${keyPipe.ino} ? 1 : 0); } catch { process.exit(0); }`;
// Dynamic import intentionally follows the injected OS failure, before the key descriptor is touched.
const { getInternalHostBootstrap } = await import("../../src/modes/rpc/internal-bootstrap.ts");
const bootstrap = getInternalHostBootstrap();
if (!bootstrap) throw new Error("bootstrap not selected");
armHostWatchdog({ lifetimeFd: bootstrap.lifetimeFd }, () => {
	process.send?.({ type: "eof" });
	process.exit(0);
});
const stdinAfter = fstatSync(0);
const stdinUntouched = stdinAfter.dev === stdinBefore.dev && stdinAfter.ino === stdinBefore.ino;
// A descendant reports whether it inherited the key descriptor: exit 0 only when that descriptor is not open in it.
const probe = spawn(process.execPath, ["-e", inheritsKeyPipeProbe], { stdio: ["ignore", "ignore", "ignore"] });
probe.once("exit", (code) =>
	process.send?.({
		type: "ready",
		key: bootstrap.key.toString("hex"),
		stdinUntouched,
		descendantSawKeyFd: code !== 0,
		lifetime: bootstrap.lifetimeFd !== undefined,
	}),
);
process.on("message", () => process.exit(0));
