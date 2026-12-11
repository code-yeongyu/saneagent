import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { CONFIG_DIR_NAME } from "../../../src/config.ts";
import { listTrustGatedProjectContentAsync } from "../../../src/core/trust-gated-content.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// The RPC trust reply must use the asynchronous walk driver (senpi#6185). A walk answered through `fs.promises` hands
// the event loop back between probes, so an immediate queued right after the call runs before the listing settles; a
// walk answered synchronously settles on microtasks alone, before any immediate.
it("lists trust-gated content for an RPC client without blocking the event loop", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "trust-rpc-async-")));
	roots.push(root);
	const parent = join(root, "repo");
	mkdirSync(join(parent, CONFIG_DIR_NAME), { recursive: true });
	writeFileSync(join(parent, CONFIG_DIR_NAME, "settings.jsonc"), "{}\n");
	const cwd = join(parent, "sub");
	mkdirSync(cwd, { recursive: true });
	const order: string[] = [];
	const listing = listTrustGatedProjectContentAsync(cwd, join(root, "agent")).then((paths) => {
		order.push("listed");
		return paths;
	});
	setImmediate(() => order.push("event loop turned"));
	expect(await listing).toContain(join(parent, CONFIG_DIR_NAME, "settings.jsonc"));
	expect(order[0]).toBe("event loop turned");
});
