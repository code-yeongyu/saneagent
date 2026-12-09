/**
 * The Notification dispatch path reads hook files at dispatch time, apart from the cached path the other events use.
 * An untrusted folder's project hook must not run there either, even when the user's global hooks-state.json holds an
 * entry that matches it: only the folder's trust decision lets project hooks run.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import askUserExtension from "../../src/core/extensions/builtin/ask-user/index.ts";
import { parseHookConfig } from "../../src/core/extensions/builtin/hooks/index.ts";
import { createHookTrustEntry, hookTrustId } from "../../src/core/extensions/builtin/hooks/trust.ts";
import type { HookSourceMetadata, HookTrustEntry } from "../../src/core/extensions/builtin/hooks/types.ts";
import { builtinExtensions } from "../../src/core/extensions/builtin/index.ts";
import type { ExtensionContext, ExtensionToolContext, QuestionResponse } from "../../src/core/extensions/types.ts";
import { createHarness } from "./harness.ts";

function notificationHook(script: string): { hooks: { Notification: unknown[] } } {
	return { hooks: { Notification: [{ hooks: [{ type: "command", command: `${process.execPath} ${script}` }] }] } };
}

function trustEntries(config: unknown, source: HookSourceMetadata): Record<string, HookTrustEntry> {
	const hooks: Record<string, HookTrustEntry> = {};
	for (const handler of parseHookConfig(config, source).executableHandlers) {
		hooks[hookTrustId(handler)] = createHookTrustEntry(handler, {
			platform: process.platform,
			updatedAt: "2026-12-08T00:00:00.000Z",
		});
	}
	return hooks;
}

/**
 * Runs one ask-user timeout through a session whose folder trust is `projectTrusted`. The folder ships a Notification
 * hook; the user's own global hooks.json ships another, which marks the dispatch as done. The global hooks-state.json
 * trusts both. Answers whether the project's hook ran.
 */
async function projectHookRan(projectTrusted: boolean): Promise<boolean> {
	const scripts = mkdtempSync(join(tmpdir(), "notification-untrusted-"));
	const projectMarker = join(scripts, "project-ran");
	const projectScript = join(scripts, "project.mjs");
	writeFileSync(
		projectScript,
		`import { writeFileSync } from 'node:fs'; process.stdin.resume(); process.stdin.on('end', () => { writeFileSync(${JSON.stringify(projectMarker)}, 'ran'); process.stdout.write('{}'); });`,
	);
	const globalScript = join(scripts, "global.mjs");
	writeFileSync(
		globalScript,
		"process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(JSON.stringify({ additionalContext: 'global-notified' })));",
	);
	const hooksExtension = builtinExtensions.find((entry) => entry.id === "hooks");
	if (hooksExtension === undefined) throw new Error("builtin hooks extension is not registered");
	const harness = await createHarness({
		extensionFactories: [
			{ factory: hooksExtension.factory, path: "<builtin:hooks>" },
			{ factory: askUserExtension, path: "<builtin:ask-user>" },
		],
		settings: { askUser: { enabled: true } },
		projectTrusted,
	});
	try {
		await harness.session.bindExtensions({});
		// The test resource loader names no hook sources, so the session's fallback reads the global hooks.json and
		// hooks-state.json from its cwd: that folder is the global hook home here.
		const agentDir = harness.tempDir;
		const senpiDir = join(harness.tempDir, ".senpi");
		mkdirSync(senpiDir, { recursive: true });
		const projectConfig = notificationHook(projectScript);
		const projectSource = join(senpiDir, "hooks.json");
		writeFileSync(projectSource, JSON.stringify(projectConfig));
		const globalConfig = notificationHook(globalScript);
		const globalSource = join(agentDir, "hooks.json");
		writeFileSync(globalSource, JSON.stringify(globalConfig));
		const hooks = {
			...trustEntries(projectConfig, {
				discoveredAt: "pre-session",
				displayOrder: 0,
				scope: "project",
				sourcePath: projectSource,
			}),
			...trustEntries(globalConfig, {
				discoveredAt: "pre-session",
				displayOrder: 0,
				scope: "global",
				sourcePath: globalSource,
			}),
		};
		writeFileSync(join(agentDir, "hooks-state.json"), JSON.stringify({ version: 1, hooks }));

		const runner = harness.getExtensionRunner();
		const timedOut: QuestionResponse = {
			answers: {},
			autoResolvedAfterMs: 1,
			status: "timed_out",
			unanswered: ["q1"],
		};
		const ctx: ExtensionContext = {
			...runner.createContext(),
			hasUI: true,
			mode: "tui",
			ui: { ...runner.createContext().ui, question: vi.fn(async () => timedOut) },
		};
		const dispatched = Promise.withResolvers<void>();
		const unsubscribe = harness.session.subscribe((event) => {
			if (
				event.type === "message_end" &&
				event.message.role === "custom" &&
				event.message.content === "global-notified"
			)
				dispatched.resolve();
		});
		const deadline = setTimeout(
			() => dispatched.reject(new Error("the Notification dispatch never finished")),
			10_000,
		);
		try {
			const tool = runner
				.getAllRegisteredTools()
				.find((entry) => entry.definition.name === "ask_user_question")?.definition;
			if (tool === undefined) throw new Error("missing ask-user tool");
			await tool.execute(
				"untrusted-notification",
				{ questions: [{ header: "Library", question: "Which library?", multiSelect: false }], waitForAnswer: true },
				undefined,
				undefined,
				ctx as ExtensionToolContext,
			);
			// Every matched handler runs before the dispatch records its result, so the project hook has run by now if it was going to.
			await dispatched.promise;
		} finally {
			clearTimeout(deadline);
			unsubscribe();
		}
		return existsSync(projectMarker);
	} finally {
		harness.cleanup();
		rmSync(scripts, { recursive: true, force: true });
	}
}

describe("a Notification hook of an untrusted folder", () => {
	it("does not run, even when the global hooks-state.json trusts it", async () => {
		expect(await projectHookRan(false)).toBe(false);
	});

	it("runs once the folder is trusted", async () => {
		expect(await projectHookRan(true)).toBe(true);
	});
});
