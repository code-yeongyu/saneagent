import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const host = fileURLToPath(
	new URL("../../src/core/extensions/builtin/permission-system/path-identity-host.ts", import.meta.url),
);

// A one-shot run that used the path identity worker must still exit on its own: the worker is a helper, never a
// reason to stay alive. A started worker held `omo --print` open forever once path rules were configured, under the
// Node build and the compiled Bun binary alike, so both runtimes are checked.
const runtimes = [
	{ name: "node", command: process.execPath, args: ["--import", "tsx"] },
	{ name: "bun", command: "bun", args: [] },
];

it.each(runtimes)(
	"a $name process that resolved a path through the identity worker exits on its own",
	({ command, args }) => {
		const root = mkdtempSync(join(tmpdir(), "path-identity-exit-"));
		try {
			const file = join(root, "file.txt");
			writeFileSync(file, "x");
			const script = [
				`import { createPathIdentityResolver } from ${JSON.stringify(host)};`,
				"const resolver = createPathIdentityResolver({ log: () => {} });",
				`const canonical = await resolver.canonicalize(${JSON.stringify(file)});`,
				"console.log(canonical.path === undefined ? 'unresolved' : 'resolved');",
			].join("\n");
			// A file, not `-e`: the worker inherits the parent's exec arguments, and `--input-type` would refuse its entry.
			const entry = join(root, "resolve.mts");
			writeFileSync(entry, script);
			const result = spawnSync(command, [...args, entry], {
				encoding: "utf8",
				timeout: 20_000,
			});
			expect(result.signal, result.stderr).toBeNull();
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout.trim()).toBe("resolved");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
	30_000,
);
