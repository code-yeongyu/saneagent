import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createLocalEventEmitter,
	type PermissionAskedEvent,
	type PermissionRepliedEvent,
} from "../../src/core/extensions/builtin/permission-system/events.ts";
import { createBuiltinParserRegistry } from "../../src/core/extensions/builtin/permission-system/parsers.ts";
import { PermissionService } from "../../src/core/extensions/builtin/permission-system/service.ts";
import { loadPermissionSettings } from "../../src/core/extensions/builtin/permission-system/settings.ts";
import { appendApproved, loadApproved } from "../../src/core/extensions/builtin/permission-system/storage.ts";
import type { Request, Ruleset } from "../../src/core/extensions/builtin/permission-system/types.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";

// Single-layer contracts live with their owners: service.test.ts (ask/reply lifecycle), parsers.test.ts,
// config.test.ts, cli.test.ts, evaluate.test.ts and storage.test.ts. This file keeps the cases that cross layers.

// Helper to create temp project directory
function createTempProject(): string {
	const tempDir = mkdtempSync(join(tmpdir(), "pi-perm-test-"));
	mkdirSync(join(tempDir, ".pi"), { recursive: true });
	return tempDir;
}

// Helper to clean up temp directory
function cleanupTempProject(dir: string): void {
	if (existsSync(dir)) {
		rmSync(dir, { recursive: true });
	}
}

// Helper to create a permission service with event tracking
function createTestService(staticRuleset: Ruleset = [], approved: Ruleset = []) {
	const emitter = createLocalEventEmitter();
	const askedEvents: PermissionAskedEvent[] = [];
	const repliedEvents: PermissionRepliedEvent[] = [];

	const unsubscribeAsked = emitter.onAsked((request) => {
		askedEvents.push(request);
	});
	const unsubscribeReplied = emitter.onReplied((event) => {
		repliedEvents.push(event);
	});

	const service = new PermissionService(staticRuleset, approved, emitter);

	return {
		service,
		emitter,
		askedEvents,
		repliedEvents,
		cleanup: () => {
			unsubscribeAsked();
			unsubscribeReplied();
			emitter.clear();
		},
	};
}

// Helper to create a request
function createRequest(overrides: Partial<Request> = {}): Request {
	return {
		id: overrides.id ?? "request-1",
		sessionID: overrides.sessionID ?? "session-1",
		permission: overrides.permission ?? "bash",
		patterns: overrides.patterns ?? ["git commit"],
		always: overrides.always ?? ["git *"],
		metadata: overrides.metadata ?? { command: "git commit -m test" },
		tool: overrides.tool,
	};
}

describe("permission integration", () => {
	describe("external directory → bash with '../' triggers external_directory permission", () => {
		it("should detect external paths in bash command", () => {
			// given
			const registry = createBuiltinParserRegistry();
			const cwd = join(realpathSync.native(tmpdir()), "project");

			// when
			const requests = registry.parse("bash", { command: "cat ../config.txt" }, cwd);

			// then
			expect(requests).toHaveLength(2);
			expect(requests[0]?.permission).toBe("bash");
			expect(requests[1]?.permission).toBe("external_directory");
			expect(requests[1]?.patterns).toContain(join(dirname(cwd), "config.txt"));
			expect(requests[1]?.originalPaths).toEqual(["../config.txt"]);
		});

		it("should detect multiple external paths", () => {
			// given
			const registry = createBuiltinParserRegistry();
			const cwd = join(realpathSync.native(tmpdir()), "project");

			// when
			const requests = registry.parse("bash", { command: "cp ../config.txt ../../backup/" }, cwd);

			// then
			const externalRequest = requests.find((r) => r.permission === "external_directory");
			expect(externalRequest).toBeDefined();
			expect(externalRequest?.patterns).toEqual([
				join(dirname(cwd), "config.txt"),
				join(dirname(dirname(cwd)), "backup"),
			]);
			expect(externalRequest?.originalPaths).toEqual(["../config.txt", "../../backup/"]);
		});
	});

	describe("JSONL persistence → approved rules survive service reconstruction", () => {
		let tempDir: string;

		beforeEach(() => {
			tempDir = createTempProject();
		});

		afterEach(() => {
			cleanupTempProject(tempDir);
		});

		it("should load approved rules after service reconstruction", async () => {
			// given - first service instance
			const { service, cleanup } = createTestService([{ permission: "bash", pattern: "*", action: "ask" }]);
			const request = createRequest({
				id: "req-persist",
				patterns: ["git commit"],
				always: ["git *"],
			});
			const askPromise = service.ask(request);
			service.reply({ requestID: "req-persist", reply: "always" });
			await askPromise;

			// Get approved rules and persist them
			const approved = service.getApproved();
			appendApproved(tempDir, tempDir, approved);
			cleanup();

			// when - create new service with loaded approved rules
			const loadedApproved = loadApproved(tempDir, tempDir);
			const {
				service: service2,
				askedEvents,
				cleanup: cleanup2,
			} = createTestService([{ permission: "bash", pattern: "*", action: "ask" }], loadedApproved);

			// Second request should auto-allow
			const result = await service2.ask(
				createRequest({
					id: "req-second",
					patterns: ["git push"],
					always: ["git *"],
				}),
			);

			// then
			expect(result).toBeUndefined();
			expect(askedEvents).toHaveLength(0);
			cleanup2();
		});

		it("should load approved rules from the agent-dir store even when project settings define sessionDir", () => {
			// given a project whose settings name a different sessionDir, with approvals in the agent-dir store
			const sessionDir = createTempProject();
			const approvedRules: Ruleset = [{ permission: "bash", pattern: "git *", action: "allow" }];
			appendApproved(tempDir, tempDir, approvedRules);
			writeFileSync(join(tempDir, ".pi", "settings.json"), JSON.stringify({ sessionDir }, null, 2));
			const settingsManager = SettingsManager.create(tempDir);

			// when settings load with the agent dir the store is keyed by
			const loaded = loadPermissionSettings(settingsManager, [], tempDir, undefined, tempDir);

			// then the store's rules load regardless of the sessionDir setting
			expect(loaded.approved).toEqual(approvedRules);
			cleanupTempProject(sessionDir);
		});
	});
});
