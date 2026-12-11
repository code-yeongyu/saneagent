import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import e04 from "../../scenarios/fused-equivalence/cases/e04-order-once-mutation-block.mjs";

// senpi#6889: two repeatable hook-less runs must not qualify as a recording.
test("E04 refuses to finish a case missing a command hook", async () => {
	const hooks = ['pre({"value":42})', 'pre({"value":7})', 'post({"value":42})'];
	for (const missing of [...hooks, undefined]) {
		const cwd = mkdtempSync(join(tmpdir(), "eq-e04-"));
		try {
			const run = e04.drive({
				box: { cwd },
				open: async () => {},
				prompt: async () => writeFileSync(join(cwd, "trace.log"), hooks.filter((hook) => hook !== missing).join("\n")),
				close: async () => {},
				reopenState: async () => {},
			});
			if (missing === undefined) await run;
			else await assert.rejects(run, { message: `E04 trace.log lacks command hook: ${missing}` });
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	}
});

// The engine's cwd is process.cwd(), which the OS resolves, and hook trust is keyed by the hooks file's path under it.
// On macOS the box lives under os.tmpdir() = /var/folders/..., a symlink to /private/var/..., so trust written under the
// unresolved path never matched and the command hooks were skipped as untrusted.
test("E04 writes its hook trust under the path the engine resolves for its cwd", async () => {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "eq-e04-link-")));
	try {
		const real = join(root, "real");
		mkdirSync(real);
		const cwd = join(root, "link");
		symlinkSync(real, cwd);
		const hooks = ['pre({"value":42})', 'pre({"value":7})', 'post({"value":42})'];
		await e04.drive({
			box: { cwd },
			open: async () => {},
			prompt: async () => writeFileSync(join(cwd, "trace.log"), hooks.join("\n")),
			close: async () => {},
			reopenState: async () => {},
		});
		const state = JSON.parse(readFileSync(join(real, ".senpi", "hooks-state.json"), "utf8"));
		const paths = new Set(Object.values(state.hooks).map((entry) => entry.sourcePath));
		assert.deepEqual([...paths], [join(real, ".senpi", "hooks.json")]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
