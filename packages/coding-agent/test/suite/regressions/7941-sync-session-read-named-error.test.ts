import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { discoverAndLoadExtensions } from "../../../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../../../src/core/extensions/runner.ts";
import type { ExtensionError } from "../../../src/core/extensions/types.ts";
import { SessionManager, SessionReadNotAwaitedError } from "../../../src/core/session-manager.ts";
import { createInMemoryModelRegistry } from "../../model-runtime-test-utils.ts";

// senpi#7941: since #7445 the SessionManager body reads return Promises. An extension written for the synchronous
// SessionManager API (for example @cortexkit/pi-magic-context 0.49.93) iterated the Promise and failed with an anonymous
// "TypeError: {} is not iterable". The read now fails with a named error that says which read must be awaited.
describe("regression #7941: a synchronous caller of an async session read gets a named error", () => {
	let tempDir: string;
	let sessionManager: SessionManager;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "senpi-7941-"));
		sessionManager = SessionManager.inMemory(tempDir);
		sessionManager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("reports the extension that iterates getBranch() without await, naming the read and the fix", async () => {
		const extensionsDir = join(tempDir, "extensions");
		mkdirSync(extensionsDir);
		writeFileSync(
			join(extensionsDir, "pi-sync-reader.js"),
			`export default function (pi) {
				pi.on("agent_end", (_event, ctx) => {
					for (const entry of ctx.sessionManager.getBranch()) void entry;
				});
			}\n`,
		);
		const loaded = await discoverAndLoadExtensions([], tempDir, tempDir);
		const runner = new ExtensionRunner(
			loaded.extensions,
			loaded.runtime,
			tempDir,
			sessionManager,
			await createInMemoryModelRegistry(AuthStorage.inMemory()),
		);
		const errors: ExtensionError[] = [];
		runner.onError((error) => errors.push(error));

		await runner.emit({ type: "agent_end", messages: [] });

		expect(errors).toMatchObject([
			{
				extensionPath: expect.stringContaining("pi-sync-reader.js"),
				event: "agent_end",
				error: expect.stringMatching(/SessionManager\.getBranch\(\) .*await/),
			},
		]);
	});

	// Public error contract: the class is exported and carries a stable code plus the read's name.
	it.each([
		["getBranch", "spread", () => [...(sessionManager.getBranch() as unknown as Iterable<unknown>)]],
		[
			"getEntries",
			"for-of",
			() => {
				for (const entry of sessionManager.getEntries() as unknown as Iterable<unknown>) void entry;
			},
		],
		["getBranch", "an array method", () => (sessionManager.getBranch() as unknown as unknown[]).filter(Boolean)],
		["getBranch", "the first index", () => (sessionManager.getBranch() as unknown as unknown[])[0]],
		["getBranch", "length", () => (sessionManager.getBranch() as unknown as unknown[]).length],
		[
			"buildSessionContext",
			"a field",
			() => (sessionManager.buildSessionContext() as unknown as { messages: unknown }).messages,
		],
		["getLeafEntry", "a field", () => (sessionManager.getLeafEntry() as unknown as { type: unknown }).type],
	])("%s read with %s throws SessionReadNotAwaitedError", (method, _shape, misuse) => {
		let thrown: unknown;
		try {
			misuse();
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(SessionReadNotAwaitedError);
		expect(thrown).toMatchObject({ name: "SessionReadNotAwaitedError", code: "session_read_not_awaited", method });
	});

	it("leaves the awaited read a native Promise with the same result", async () => {
		const pending = sessionManager.getBranch();
		// A native Promise keeps await's fast path, so awaiting callers see unchanged ordering.
		expect(Promise.resolve(pending)).toBe(pending);
		expect((await pending).map((entry) => entry.type)).toEqual(["message"]);
	});
});
