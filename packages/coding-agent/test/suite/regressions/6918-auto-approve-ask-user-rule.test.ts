/**
 * senpi#6918: a tool's `autoApproveAsk` approves an `ask` that comes from the preset's own rules, never one the user
 * wrote (settings or CLI). Covers the tool_call path (`PermissionService.ask`) and the nested dispatch path.
 */
import { describe, expect, it } from "vitest";
import { rulesForPreset } from "../../../src/core/extensions/builtin/permission-system/config.ts";
import { createDispatchAuthorizer } from "../../../src/core/extensions/builtin/permission-system/dispatch-policy.ts";
import { createLocalEventEmitter } from "../../../src/core/extensions/builtin/permission-system/events.ts";
import { createBuiltinParserRegistry } from "../../../src/core/extensions/builtin/permission-system/parsers.ts";
import { PermissionService } from "../../../src/core/extensions/builtin/permission-system/service.ts";
import type { Ruleset } from "../../../src/core/extensions/builtin/permission-system/types.ts";

const USER_ASK: Ruleset = [{ permission: "thread_close", pattern: "*", action: "ask" }];
const PRESET: Ruleset = rulesForPreset("workspace");

/** Whether `ask` with autoApproveAsk prompted: a prompt is answered "reject" so the call settles. */
async function prompted(ruleset: Ruleset): Promise<boolean> {
	const emitter = createLocalEventEmitter();
	const service = new PermissionService(ruleset, [], emitter, { name: "workspace", layer: "cli" });
	let asked = false;
	emitter.onAsked((pending) => {
		asked = true;
		service.reply({ requestID: pending.id, reply: "reject" });
	});
	await service
		.ask(
			{ sessionID: "s", permission: "thread_close", patterns: ["t-1"], always: [], metadata: {} },
			{ autoApproveAsk: true },
		)
		.catch(() => undefined);
	service.dispose();
	return asked;
}

function dispatchAction(ruleset: Ruleset): string {
	const service = new PermissionService(ruleset, [], createLocalEventEmitter(), { name: "workspace", layer: "cli" });
	const tool = {
		name: "thread_close",
		permissionParser: () => [
			{ permission: "thread_close", patterns: ["t-1"], always: [], autoApproveAsk: true as const },
		],
	};
	const authorizer = createDispatchAuthorizer(
		{ getAllTools: () => [tool] as never },
		() => ({ service, parsers: createBuiltinParserRegistry(), preset: "workspace", setupError: null }),
		async () => undefined,
	);
	const action = authorizer.policy(
		{ toolCallId: "c-1", toolName: "thread_close", input: {}, identity: { owner: {}, metadata: "thread_close" } },
		{ cwd: "/", sessionManager: undefined } as never,
	).action;
	service.dispose();
	return action;
}

describe("autoApproveAsk is scoped to the preset's asks (#6918)", () => {
	it("tool_call: a user's explicit ask rule still prompts", async () => {
		expect(await prompted([...PRESET, ...USER_ASK])).toBe(true);
	});

	it("tool_call: the preset's blanket ask is approved without a prompt", async () => {
		expect(await prompted(PRESET)).toBe(false);
	});

	it("dispatch: a user's explicit ask rule still asks", () => {
		expect(dispatchAction([...PRESET, ...USER_ASK])).toBe("ask");
	});

	it("dispatch: the preset's blanket ask is allowed", () => {
		expect(dispatchAction(PRESET)).toBe("allow");
	});
});
