import { describe, expect, it, vi } from "vitest";
import { createLocalEventEmitter } from "../../src/core/extensions/builtin/permission-system/events.ts";
import { handleNoUI } from "../../src/core/extensions/builtin/permission-system/non-interactive.ts";
import { PermissionService } from "../../src/core/extensions/builtin/permission-system/service.ts";
import {
	CorrectedError,
	DENIAL_IS_FINAL,
	DeniedError,
	RejectedError,
	type Request,
	type Ruleset,
} from "../../src/core/extensions/builtin/permission-system/types.ts";

// =============================================================================
// Test Helpers
// =============================================================================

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

function createService(staticRuleset: Ruleset = [], approved: Ruleset = []) {
	const emitter = createLocalEventEmitter();
	const askedEvents: Request[] = [];
	const repliedEvents: Array<{
		requestID: string;
		sessionID: string;
		reply: "once" | "always" | "reject" | "allow";
	}> = [];

	emitter.onAsked((request) => {
		askedEvents.push(request);
	});
	emitter.onReplied((event) => {
		repliedEvents.push(event);
	});

	return {
		emitter,
		askedEvents,
		repliedEvents,
		service: new PermissionService(staticRuleset, approved, emitter),
	};
}

// =============================================================================
// Mode Tests
// =============================================================================

describe("Permission System - Multi-Mode Tests", () => {
	describe("Print Mode (ctx.hasUI === false)", () => {
		it("auto-denies with helpful message when no rules match", () => {
			// given
			const request = createRequest({ id: "print-test-1", permission: "bash", patterns: ["rm -rf /"] });
			const emittedEvents: Array<{ event: string; data: unknown }> = [];
			const emitEvent = (event: string, data: unknown) => emittedEvents.push({ event, data });

			// when
			const result = handleNoUI(request, { emitEvent });

			// then
			expect(result).toEqual({
				requestID: "print-test-1",
				reply: "reject",
				refusal: `Permission required for bash (rm -rf /), and there is no UI to ask, so the call did not run. ${DENIAL_IS_FINAL} The user can allow it with --permission bash=allow.`,
			});
			expect(emittedEvents).toHaveLength(1);
			expect(emittedEvents[0]).toEqual({
				event: "permission_asked",
				data: request,
			});
		});
	});

	describe("RPC Mode", () => {
		it("handles multiple pending permissions in same session", async () => {
			// given
			const { service } = createService([]);

			// when - multiple asks in same session
			const ask1 = service.ask(createRequest({ id: "rpc-multi-1", permission: "bash", patterns: ["ls"] }));
			const ask2 = service.ask(createRequest({ id: "rpc-multi-2", permission: "edit", patterns: ["file.ts"] }));

			// then - both should be pending
			expect(service.list()).toHaveLength(2);

			// Reply to first - should not affect second (different permissions)
			service.reply({ requestID: "rpc-multi-1", reply: "once" });
			await expect(ask1).resolves.toBeUndefined();

			// second should still be pending
			expect(service.list()).toHaveLength(1);

			// cleanup
			service.reply({ requestID: "rpc-multi-2", reply: "reject" });
			await expect(ask2).rejects.toBeInstanceOf(RejectedError);
		});
	});

	describe("Event Subscriber Payloads", () => {
		it("permission_asked event has correct Request payload shape", () => {
			// given
			const emitter = createLocalEventEmitter();
			const askedHandler = vi.fn();
			emitter.onAsked(askedHandler);

			const request: Request = {
				id: "test-req-1",
				sessionID: "test-sess-1",
				permission: "bash",
				patterns: ["git commit", "git push"],
				always: ["git *"],
				metadata: { command: "git commit -m test" },
				tool: {
					messageID: "msg-1",
					callID: "call-1",
				},
			};

			// when
			emitter.emitAsked(request);

			// then
			expect(askedHandler).toHaveBeenCalledTimes(1);
			const payload = askedHandler.mock.calls[0][0];
			expect(payload).toMatchObject({
				id: "test-req-1",
				sessionID: "test-sess-1",
				permission: "bash",
				patterns: ["git commit", "git push"],
				always: ["git *"],
				metadata: { command: "git commit -m test" },
				tool: {
					messageID: "msg-1",
					callID: "call-1",
				},
			});
		});

		it("permission_replied event has correct payload shape", () => {
			// given
			const emitter = createLocalEventEmitter();
			const repliedHandler = vi.fn();
			emitter.onReplied(repliedHandler);

			// when
			emitter.emitReplied("req-123", "sess-456", "always");

			// then
			expect(repliedHandler).toHaveBeenCalledTimes(1);
			const payload = repliedHandler.mock.calls[0][0];
			expect(payload).toEqual({
				requestID: "req-123",
				sessionID: "sess-456",
				reply: "always",
			});
		});

		it("permission_replied includes correct reply type for once", () => {
			// given
			const emitter = createLocalEventEmitter();
			const repliedHandler = vi.fn();
			emitter.onReplied(repliedHandler);

			// when
			emitter.emitReplied("req-1", "sess-1", "once");

			// then
			expect(repliedHandler).toHaveBeenCalledWith({
				requestID: "req-1",
				sessionID: "sess-1",
				reply: "once",
			});
		});

		it("permission_replied includes correct reply type for reject", () => {
			// given
			const emitter = createLocalEventEmitter();
			const repliedHandler = vi.fn();
			emitter.onReplied(repliedHandler);

			// when
			emitter.emitReplied("req-1", "sess-1", "reject");

			// then
			expect(repliedHandler).toHaveBeenCalledWith({
				requestID: "req-1",
				sessionID: "sess-1",
				reply: "reject",
			});
		});

		it("multiple handlers receive the same payload", () => {
			// given
			const emitter = createLocalEventEmitter();
			const handler1 = vi.fn();
			const handler2 = vi.fn();
			emitter.onAsked(handler1);
			emitter.onAsked(handler2);

			const request = createRequest({ id: "multi-handler-test" });

			// when
			emitter.emitAsked(request);

			// then
			expect(handler1).toHaveBeenCalledWith(request);
			expect(handler2).toHaveBeenCalledWith(request);
		});
	});

	describe("Mode Transitions", () => {
		it("handles ask -> reply -> ask sequence in interactive mode", async () => {
			const { service } = createService([]);

			// First ask
			const ask1 = service.ask(createRequest({ id: "seq-1", permission: "bash", patterns: ["ls"] }));
			service.reply({ requestID: "seq-1", reply: "once" });
			await expect(ask1).resolves.toBeUndefined();

			// Second ask (should prompt again since "once" was used)
			const ask2 = service.ask(createRequest({ id: "seq-2", permission: "bash", patterns: ["pwd"] }));
			expect(service.list()).toHaveLength(1); // Pending again

			// cleanup
			service.reply({ requestID: "seq-2", reply: "reject" });
			await expect(ask2).rejects.toBeInstanceOf(RejectedError);
		});

		it("handles ask -> always -> subsequent auto-allow", async () => {
			const { service } = createService([]);

			// First ask with always
			const ask1 = service.ask(
				createRequest({ id: "always-1", permission: "bash", patterns: ["git *"], always: ["git *"] }),
			);
			service.reply({ requestID: "always-1", reply: "always" });
			await expect(ask1).resolves.toBeUndefined();

			// Subsequent matching ask should auto-allow
			await expect(
				service.ask(createRequest({ id: "always-2", permission: "bash", patterns: ["git commit"] })),
			).resolves.toBeUndefined();
		});
	});
});

// =============================================================================
// Ported Tests from opencode
// =============================================================================

describe("Permission System - Ported from opencode", () => {
	describe("Auto-respond patterns", () => {
		it("auto-allows when session has auto-accept enabled", async () => {
			// Simulates auto-accept behavior where certain sessions/directories
			// have permissions automatically granted
			const { service } = createService([]);

			// In auto-accept mode, we can pre-populate approved rules
			const autoAcceptRules: Ruleset = [{ permission: "bash", pattern: "git *", action: "allow" }];
			// biome-ignore lint/complexity/useLiteralKeys: emitter is private, accessed via bracket notation for test
			const serviceWithAutoAccept = new PermissionService([], autoAcceptRules, service["emitter"]);

			// Should auto-allow without prompting
			await expect(
				serviceWithAutoAccept.ask(createRequest({ permission: "bash", patterns: ["git commit"] })),
			).resolves.toBeUndefined();
		});

		it("auto-denies dangerous patterns even in auto-accept mode", async () => {
			const { service } = createService([{ permission: "bash", pattern: "rm -rf /", action: "deny" }]);

			// Even with auto-accept for some patterns, dangerous ones should still deny
			await expect(
				service.ask(createRequest({ permission: "bash", patterns: ["rm -rf /"] })),
			).rejects.toBeInstanceOf(DeniedError);
		});

		it("directory-scoped auto-accept", async () => {
			// Simulates directory-level auto-accept where specific directories
			// have blanket permissions
			const directoryRules: Ruleset = [
				{ permission: "edit", pattern: "/tmp/project/*", action: "allow" },
				{ permission: "read", pattern: "/tmp/project/*", action: "allow" },
			];
			const { service } = createService([], directoryRules);

			await expect(
				service.ask(createRequest({ permission: "edit", patterns: ["/tmp/project/file.ts"] })),
			).resolves.toBeUndefined();
		});

		it("a later configured rule overrides an earlier one in last-match order", async () => {
			// given a base allow and a later configured deny for rm (approvals are allow-only under HIGH 1,
			// so the override lives in the configured ruleset, where last-match-wins applies)
			const rules: Ruleset = [
				{ permission: "bash", pattern: "*", action: "allow" },
				{ permission: "bash", pattern: "rm *", action: "deny" },
			];
			const { service } = createService(rules);

			await expect(
				service.ask(createRequest({ permission: "bash", patterns: ["rm -rf tmp"] })),
			).rejects.toBeInstanceOf(DeniedError);

			await expect(
				service.ask(createRequest({ permission: "bash", patterns: ["ls -la"] })),
			).resolves.toBeUndefined();
		});
	});

	describe("Edge cases from next.test.ts", () => {
		it("handles empty patterns array", async () => {
			const { service } = createService([]);
			const request = createRequest({ id: "empty-patterns", patterns: [] });

			// Empty patterns should resolve immediately (nothing to check)
			await expect(service.ask(request)).resolves.toBeUndefined();
		});

		it("handles corrected error with message", async () => {
			const { service } = createService([]);

			const ask = service.ask(createRequest({ id: "corrected-test" }));
			service.reply({ requestID: "corrected-test", reply: "reject", message: "Please use git status instead" });

			const err = await ask.catch((e) => e);
			expect(err).toBeInstanceOf(CorrectedError);
			expect(err.feedback).toBe("Please use git status instead");
			expect(err.message).toContain("Please use git status instead");
		});
	});
});
