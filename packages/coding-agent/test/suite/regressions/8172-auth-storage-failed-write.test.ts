import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";

// Regression for senpi#8172: a failed auth.json write must leave the
// in-memory credential state unchanged, not ahead of disk.
describe("AuthStorage failed writes (senpi#8172)", () => {
	const tempDir = join(tmpdir(), `pi-test-auth-8172-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	const authJsonPath = join(tempDir, "auth.json");

	beforeEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true });
		mkdirSync(tempDir, { recursive: true });
		writeFileSync(
			authJsonPath,
			JSON.stringify(
				{
					openai: {
						type: "api_key",
						key: "primary-key",
						accounts: [
							{ name: "default", key: "primary-key", source: "login" },
							{ name: "work", key: "work-key", source: "login" },
						],
						pinned: "work",
					},
				},
				null,
				2,
			),
		);
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true });
	});

	/** Block the staged temp file so the atomic write fails after the mutation is computed. */
	function blockWrite(): void {
		mkdirSync(`${authJsonPath}.${process.pid}.tmp`);
	}

	test("set surfaces the write error and does not adopt the new credential in memory", () => {
		const storage = AuthStorage.create(authJsonPath);
		blockWrite();

		expect(() => storage.set("anthropic", { type: "api_key", key: "new-key" })).toThrow();
		expect(storage.has("anthropic")).toBe(false);
		expect(JSON.parse(readFileSync(authJsonPath, "utf-8")).anthropic).toBeUndefined();
	});

	test("remove surfaces the write error and keeps the credential in memory", () => {
		const storage = AuthStorage.create(authJsonPath);
		blockWrite();

		expect(() => storage.remove("openai")).toThrow();
		expect(storage.has("openai")).toBe(true);
		expect(JSON.parse(readFileSync(authJsonPath, "utf-8")).openai).toBeDefined();
	});

	test("setSlot surfaces the write error and keeps the old slot in memory", () => {
		const storage = AuthStorage.create(authJsonPath);
		blockWrite();

		expect(() => storage.setSlot("openai", { name: "default", key: "rotated-key", source: "login" })).toThrow();
		expect(storage.listSlots("openai").find((slot) => slot.name === "default")?.key).toBe("primary-key");
	});

	test("removeSlot surfaces the write error and keeps the slot in memory", () => {
		const storage = AuthStorage.create(authJsonPath);
		blockWrite();

		expect(() => storage.removeSlot("openai", "work")).toThrow();
		expect(storage.listSlots("openai").map((slot) => slot.name)).toEqual(["default", "work"]);
	});
});
