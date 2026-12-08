import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { collectAuthDiagnostics, interactiveAuthNotices } from "../../../src/main.ts";

/**
 * senpi#3499 items 3 and 4: a notice id from slot names alone hid a different key saved under the same name,
 * stale seen ids survived until something new was marked, and model listing dropped a failed seen-file write.
 */
const expires = 4_102_444_800_000;
const NOTICE = "an API key saved earlier";
const oauthSlot = { name: "default", source: "login", access: "old-access", refresh: "old-refresh", expires };
const pool = (key: string) => ({
	openrouter: {
		type: "oauth",
		access: "old-access",
		refresh: "old-refresh",
		expires,
		accounts: [oauthSlot, { name: "login-2", source: "login", key }],
	},
});
const count = (lines: readonly string[]) => lines.filter((line) => line.includes(NOTICE)).length;
const listModels = async (storage: AuthStorage) =>
	(await collectAuthDiagnostics(storage, "model listing", { persistSeen: true })).map((d) => d.message);

describe("credential notice ids follow the key, and the seen record stays current (senpi#3499)", () => {
	let dir: string;
	let authPath: string;
	let seenPath: string;
	const launch = () => AuthStorage.create(authPath);
	const seenIds = (): unknown => JSON.parse(readFileSync(seenPath, "utf-8")).ids;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "senpi-3499-keyed-"));
		authPath = join(dir, "agent", "auth.json");
		seenPath = join(dir, "agent", "auth-notices-seen.json");
		mkdirSync(join(dir, "agent"), { recursive: true });
		writeFileSync(authPath, JSON.stringify(pool("sk-first-material-3499")));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("shows the notice again when a different key is saved under the same slot name", async () => {
		expect(count(await listModels(launch()))).toBe(1);
		expect(count(await listModels(launch()))).toBe(0);

		writeFileSync(authPath, JSON.stringify(pool("sk-second-material-3499")));
		expect(count(await listModels(launch()))).toBe(1);
	});

	it("keeps key material out of the seen record and salts it per directory", async () => {
		await listModels(launch());
		const raw = readFileSync(seenPath, "utf-8");
		expect(raw).not.toContain("sk-first-material-3499");
		const parsed = JSON.parse(raw) as { salt: string; ids: string[] };
		expect(parsed.salt.length).toBeGreaterThanOrEqual(32);
		expect(parsed.ids).toHaveLength(1);

		// Another directory with the same pool gets a different salt, so the ids cannot be compared across stores.
		const other = mkdtempSync(join(tmpdir(), "senpi-3499-keyed-other-"));
		try {
			mkdirSync(join(other, "agent"), { recursive: true });
			writeFileSync(join(other, "agent", "auth.json"), JSON.stringify(pool("sk-first-material-3499")));
			await listModels(AuthStorage.create(join(other, "agent", "auth.json")));
			const otherIds = JSON.parse(readFileSync(join(other, "agent", "auth-notices-seen.json"), "utf-8")).ids;
			expect(otherIds).not.toEqual(parsed.ids);
		} finally {
			rmSync(other, { recursive: true, force: true });
		}
	});

	it("prunes stale ids even when nothing new is marked, in model listing and the TUI", async () => {
		await listModels(launch());
		expect(seenIds()).toHaveLength(1);

		// The unused key is removed: no notice is pending, and its id must not linger.
		writeFileSync(authPath, JSON.stringify({ openrouter: { ...pool("x").openrouter, accounts: [oauthSlot] } }));
		expect(count(await listModels(launch()))).toBe(0);
		expect(seenIds()).toEqual([]);

		writeFileSync(authPath, JSON.stringify(pool("sk-first-material-3499")));
		await listModels(launch());
		writeFileSync(authPath, JSON.stringify({ openrouter: { ...pool("x").openrouter, accounts: [oauthSlot] } }));
		const notices = await interactiveAuthNotices(launch());
		expect(notices.messages).toEqual([]);
		expect(seenIds()).toEqual([]);
	});

	it("model listing reports a failed seen-file write", async () => {
		mkdirSync(seenPath);
		const shown = await listModels(launch());
		expect(count(shown)).toBe(1);
		expect(shown.some((line) => line.includes("Could not record which credential notices were shown"))).toBe(true);
	});
});
