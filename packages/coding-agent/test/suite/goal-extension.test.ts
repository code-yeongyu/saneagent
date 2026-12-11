import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GOAL_USER_GRACE_DELAY_MS } from "../../src/core/extensions/builtin/goal/continuation.ts";
import goalExtension from "../../src/core/extensions/builtin/goal/index.ts";
import { goalFilePath, readGoal } from "../../src/core/extensions/builtin/goal/store.ts";
import { didTerminalProviderErrorEndTurn } from "../../src/core/extensions/builtin/goal/terminal-provider-error.ts";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
	ToolDefinition,
} from "../../src/core/extensions/types.ts";
import { GOAL_CONTINUATION_MESSAGE_TYPE } from "../../src/core/messages.ts";
import type { SessionEntry } from "../../src/core/session-manager.ts";

type AnyTool = ToolDefinition<any, any, any>;
type Handler = (event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown;
type SentMessage = { message: { customType: string; content: string; display: boolean }; options: unknown };

interface GoalHarness {
	tools: Map<string, AnyTool>;
	commands: Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>;
	handlers: Map<string, Handler[]>;
	sent: SentMessage[];
	continuationQueued: Promise<void>;
}

function createGoalHarness(): GoalHarness {
	const tools = new Map<string, AnyTool>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
	const handlers = new Map<string, Handler[]>();
	const sent: SentMessage[] = [];
	let markContinuationQueued: () => void = () => {};
	const continuationQueued = new Promise<void>((resolve) => {
		markContinuationQueued = resolve;
	});
	const pi = {
		registerTool: (tool: AnyTool) => tools.set(tool.name, tool),
		registerCommand: (name: string, options: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) =>
			commands.set(name, options),
		on: (event: string, handler: Handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		sendMessage: (message: SentMessage["message"], options: unknown) => {
			sent.push({ message, options });
			markContinuationQueued();
		},
		registerEntryRenderer: () => {},
		appendEntry: () => {},
	} as unknown as ExtensionAPI;
	goalExtension(pi);
	return { tools, commands, handlers, sent, continuationQueued };
}

const tempDirs: string[] = [];

async function makeCtx(threadId = "thread-test", branchEntries: SessionEntry[] = []): Promise<ExtensionContext> {
	const dir = await mkdtemp(join(tmpdir(), "senpi-goal-ext-"));
	tempDirs.push(dir);
	return {
		hasUI: false,
		cwd: dir,
		isIdle: () => true,
		hasPendingMessages: () => false,
		ui: { notify: () => {}, select: async () => undefined, setStatus: () => {} },
		sessionManager: {
			getSessionFile: () => join(dir, "session.jsonl"),
			getSessionDir: () => dir,
			getSessionId: () => threadId,
			getBranch: () => branchEntries,
		},
		isProjectTrusted: () => true,
	} as unknown as ExtensionContext;
}

/**
 * Two delivered continuations make the calling turn the third goal turn, which
 * is the floor `update_goal(blocked)` enforces before a model-declared block.
 */
function earnedBlockBranch(): SessionEntry[] {
	const timestamp = new Date().toISOString();
	return [0, 1].map(
		() =>
			({
				type: "custom_message",
				customType: GOAL_CONTINUATION_MESSAGE_TYPE,
				content: "Continue working toward the active thread goal.",
				display: false,
				timestamp,
			}) as unknown as SessionEntry,
	);
}

function todoStateEntry(
	phases: Array<{ name: string; tasks: Array<{ content: string; status: string }> }>,
): SessionEntry {
	return {
		type: "custom",
		customType: "senpi.todo-state",
		data: { schema: "v2", phases },
	} as unknown as SessionEntry;
}

async function makeUiCtx(
	onStatus: (key: string, text: string | undefined) => void,
	threadId = "thread-ui",
): Promise<ExtensionContext> {
	const base = await makeCtx(threadId);
	return {
		...base,
		hasUI: true,
		ui: { notify: () => {}, select: async () => undefined, setStatus: onStatus },
		isProjectTrusted: () => true,
	} as unknown as ExtensionContext;
}

async function makeNotifyingCtx(
	notices: string[],
	threadId: string,
	branchEntries: SessionEntry[] = [],
): Promise<ExtensionContext> {
	const base = await makeCtx(threadId, branchEntries);
	return {
		...base,
		hasUI: true,
		ui: { notify: (message: string) => notices.push(message), select: async () => undefined, setStatus: () => {} },
		isProjectTrusted: () => true,
	} as unknown as ExtensionContext;
}

function storeRefFor(ctx: ExtensionContext) {
	return {
		baseDir: join(ctx.sessionManager.getSessionDir(), "extensions", "goal"),
		threadId: ctx.sessionManager.getSessionId(),
	};
}

describe("goal extension contract (budget-free)", () => {
	it("treats provider-owned watchdog aborts as terminal provider errors", () => {
		expect(
			didTerminalProviderErrorEndTurn({
				type: "agent_end",
				messages: [fauxAssistantMessage("", { stopReason: "aborted" })],
				willRetry: false,
				abortSource: "provider",
			}),
		).toBe(true);
	});
	afterEach(async () => {
		await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
	});

	it("registers the three codex-aligned tools and the /goal command", () => {
		const { tools, commands } = createGoalHarness();
		expect([...tools.keys()].sort()).toEqual(["create_goal", "get_goal", "update_goal"]);
		expect(commands.has("goal")).toBe(true);
	});

	it("exposes a budget-free create_goal schema (objective only)", () => {
		const { tools } = createGoalHarness();
		const schema = tools.get("create_goal")?.parameters as {
			type: string;
			properties: Record<string, unknown>;
			required: string[];
			additionalProperties: boolean;
		};
		expect(schema.type).toBe("object");
		expect(Object.keys(schema.properties)).toEqual(["objective"]);
		expect(schema.required).toEqual(["objective"]);
		expect(schema.additionalProperties).toBe(false);
		const serialized = JSON.stringify(tools.get("create_goal")).toLowerCase();
		expect(serialized).not.toContain("token_budget");
		expect(serialized).not.toContain("budget");
	});

	it("exposes blocked updates with limit-aware goal guidance and no budget language", () => {
		const { tools } = createGoalHarness();
		const create = tools.get("create_goal");
		const update = tools.get("update_goal");
		const serialized = JSON.stringify(update).toLowerCase();
		expect(create?.description).toMatch(/4,000.*file/i);
		expect(JSON.stringify(create?.parameters)).toMatch(/4,000.*file/i);
		expect(serialized).toContain("complete");
		expect(serialized).toContain("blocked");
		expect(serialized).toContain("reason");
		expect(serialized).not.toContain("budget");
		expect(JSON.stringify(tools.get("get_goal")).toLowerCase()).not.toContain("budget");
	});

	it("creates, reads, and completes a goal through the tools and file store", async () => {
		const { tools } = createGoalHarness();
		const ctx = await makeCtx();
		const ref = storeRefFor(ctx);

		const created = await tools
			.get("create_goal")
			?.execute("c1", { objective: "Ship goal builtin" }, undefined, undefined, ctx as ExtensionToolContext);
		expect(created).toBeDefined();
		const persisted = await readGoal(ref);
		expect(persisted?.objective).toBe("Ship goal builtin");
		expect(persisted?.status).toBe("active");
		expect(persisted).not.toHaveProperty("tokenBudget");
		expect(goalFilePath(ref)).toContain(join("extensions", "goal"));

		const got = await tools.get("get_goal")?.execute("g1", {}, undefined, undefined, ctx as ExtensionToolContext);
		expect(JSON.parse(textOf(got))).toMatchObject({ goal: { objective: "Ship goal builtin", status: "active" } });
		expect(textOf(got).toLowerCase()).not.toContain("budget");

		await tools
			.get("update_goal")
			?.execute("u1", { status: "complete" }, undefined, undefined, ctx as ExtensionToolContext);
		expect((await readGoal(ref))?.status).toBe("complete");
	});

	it("replaces a completed goal through create_goal, archives it, and rejects unfinished goals", async () => {
		const { tools } = createGoalHarness();
		const ctx = await makeCtx("thread/complete-create");
		const ref = storeRefFor(ctx);
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "First" }, undefined, undefined, ctx as ExtensionToolContext);
		await tools
			.get("update_goal")
			?.execute("u1", { status: "complete" }, undefined, undefined, ctx as ExtensionToolContext);

		const replacement = await tools
			.get("create_goal")
			?.execute("c2", { objective: "Second" }, undefined, undefined, ctx as ExtensionToolContext);
		expect(JSON.parse(textOf(replacement))).toMatchObject({ goal: { objective: "Second", status: "active" } });
		const history = await readFile(join(ref.baseDir, `${encodeURIComponent(ref.threadId)}.history.jsonl`), "utf8");
		expect(history.trim().split("\n")).toHaveLength(1);
		expect(JSON.parse(history)).toMatchObject({ objective: "First", status: "complete" });

		const unfinished = await makeCtx("thread-active-create");
		await tools
			.get("create_goal")
			?.execute("c3", { objective: "Active" }, undefined, undefined, unfinished as ExtensionToolContext);
		await expect(
			tools
				.get("create_goal")
				?.execute("c4", { objective: "Replacement" }, undefined, undefined, unfinished as ExtensionToolContext),
		).rejects.toThrow("unfinished goal");
	});

	it("spills an oversized objective with a marker-aware stored objective and notice", async () => {
		const { tools } = createGoalHarness();
		const ctx = await makeCtx("thread/oversized objective");
		const ref = storeRefFor(ctx);
		const objective = "x".repeat(4_200);

		const result = await tools
			.get("create_goal")
			?.execute("c1", { objective }, undefined, undefined, ctx as ExtensionToolContext);
		const goal = await readGoal(ref);
		expect(textOf(result)).toContain("Objective was truncated; full objective saved to");
		expect([...String(goal?.objective)].length).toBeLessThanOrEqual(4_000);
		expect(goal?.objective).toContain("[truncated; full objective:");
		expect(await readFile(join(ref.baseDir, `${encodeURIComponent(ref.threadId)}.objective-full.txt`), "utf8")).toBe(
			objective,
		);
	});

	it("requires a reason to block and suppresses continuation while blocked", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const ctx = await makeCtx("thread-test", earnedBlockBranch());
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Wait for a decision" }, undefined, undefined, ctx as ExtensionToolContext);
		await expect(
			tools
				.get("update_goal")
				?.execute("u1", { status: "blocked" }, undefined, undefined, ctx as ExtensionToolContext),
		).rejects.toThrow("reason is required");
		await expect(
			tools
				.get("update_goal")
				?.execute(
					"u2",
					{ status: "complete", reason: "not allowed" },
					undefined,
					undefined,
					ctx as ExtensionToolContext,
				),
		).rejects.toThrow("reason must not be provided");
		await tools
			.get("update_goal")
			?.execute(
				"u3",
				{ status: "blocked", reason: "Waiting on a user decision" },
				undefined,
				undefined,
				ctx as ExtensionToolContext,
			);
		await runHandlers(
			handlers,
			"agent_end",
			{ type: "agent_end", messages: [assistantMessageWithStopReason("stop")] },
			ctx,
		);

		expect(await readGoal(storeRefFor(ctx))).toMatchObject({
			status: "blocked",
			blockedReason: "Waiting on a user decision",
			blockedAt: expect.any(Number),
		});
		expect(sent).toHaveLength(0);
	});

	it("treats an empty, whitespace-only, or null reason as omitted when completing a goal", async () => {
		for (const reason of ["", "   ", null]) {
			const { tools } = createGoalHarness();
			const ctx = await makeCtx(`thread/blank-reason-${String(reason)}`);
			const ref = storeRefFor(ctx);
			await tools
				.get("create_goal")
				?.execute(
					"c1",
					{ objective: "Complete despite sloppy args" },
					undefined,
					undefined,
					ctx as ExtensionToolContext,
				);

			await tools
				.get("update_goal")
				?.execute("u1", { status: "complete", reason }, undefined, undefined, ctx as ExtensionToolContext);

			expect((await readGoal(ref))?.status).toBe("complete");
		}
	});

	it("still rejects blocking with a blank reason", async () => {
		const { tools } = createGoalHarness();
		const ctx = await makeCtx("thread/blank-reason-blocked");
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Block with blank reason" }, undefined, undefined, ctx as ExtensionToolContext);

		await expect(
			tools
				.get("update_goal")
				?.execute("u1", { status: "blocked", reason: "  " }, undefined, undefined, ctx as ExtensionToolContext),
		).rejects.toThrow("reason is required");
		expect((await readGoal(storeRefFor(ctx)))?.status).toBe("active");
	});

	it("queues a hidden continuation prompt after agent_end while a goal is active", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const ctx = await makeCtx();
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Keep going" }, undefined, undefined, ctx as ExtensionToolContext);

		await runHandlers(handlers, "agent_start", { type: "agent_start" }, ctx);
		await runHandlers(
			handlers,
			"agent_end",
			{ type: "agent_end", messages: [assistantMessageWithStopReason("stop")] },
			ctx,
		);

		expect(sent).toHaveLength(1);
		expect(sent[0]?.message.customType).toBe("goal-continuation");
		expect(sent[0]?.message.display).toBe(false);
		expect(sent[0]?.message.content.toLowerCase()).not.toContain("token budget");
	});

	it("does not queue a hidden continuation prompt after an aborted agent_end", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const ctx = await makeCtx();
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Stop when aborted" }, undefined, undefined, ctx as ExtensionToolContext);

		await runHandlers(handlers, "agent_start", { type: "agent_start" }, ctx);
		await runHandlers(
			handlers,
			"agent_end",
			{ type: "agent_end", messages: [assistantMessageWithStopReason("aborted")] },
			ctx,
		);

		expect(sent).toHaveLength(0);
	});

	it("does not queue a hidden continuation prompt after an error agent_end", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const ctx = await makeCtx();
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Stop when provider errors" }, undefined, undefined, ctx as ExtensionToolContext);

		await runHandlers(handlers, "agent_start", { type: "agent_start" }, ctx);
		await runHandlers(
			handlers,
			"agent_end",
			{ type: "agent_end", messages: [assistantMessageWithStopReason("error")] },
			ctx,
		);

		expect(sent).toHaveLength(0);
	});

	it("keeps a goal active when a provider error ends after retries are exhausted", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const notices: string[] = [];
		const ctx = await makeNotifyingCtx(notices, "thread-terminal-provider-error");
		await tools
			.get("create_goal")
			?.execute(
				"c1",
				{ objective: "Recover from provider errors" },
				undefined,
				undefined,
				ctx as ExtensionToolContext,
			);

		await runHandlers(handlers, "agent_start", { type: "agent_start" }, ctx);
		await runHandlers(
			handlers,
			"agent_end",
			{ type: "agent_end", messages: [assistantMessageWithStopReason("error")], willRetry: false },
			ctx,
		);

		expect(await readGoal(storeRefFor(ctx))).toMatchObject({ status: "active" });
		expect(notices).toEqual([]);
		expect(sent).toHaveLength(0);
		await runHandlers(handlers, "agent_settled", { type: "agent_settled" }, ctx);
		expect(sent).toHaveLength(1);
	});

	it("keeps a terminal provider error active and queues one recovery after settlement", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const notices: string[] = [];
		const ctx = await makeNotifyingCtx(notices, "thread-sdk-oauth-exhausted");
		await tools
			.get("create_goal")
			?.execute(
				"c1",
				{ objective: "Survive account exhaustion" },
				undefined,
				undefined,
				ctx as ExtensionToolContext,
			);

		await runHandlers(handlers, "agent_start", { type: "agent_start" }, ctx);
		// The account-rotating proxy reports exhaustion as an assistant message with
		// stopReason "stop" and zero usage, so the goal must treat it as a terminal
		// provider error, not a clean turn end.
		const exhaustionMessage = {
			...assistantMessageWithStopReason("stop"),
			api: "claude-sdk-oauth",
			content: [
				{
					type: "text",
					text: "API Error: Server is temporarily limiting requests (not your usage limit) · All 3 accounts exhausted. Retry in 300s.",
				},
			],
		};
		await runHandlers(
			handlers,
			"agent_end",
			{ type: "agent_end", messages: [exhaustionMessage], willRetry: false },
			ctx,
		);

		expect(await readGoal(storeRefFor(ctx))).toMatchObject({ status: "active" });
		expect(sent).toHaveLength(0);
		await runHandlers(handlers, "agent_settled", { type: "agent_settled" }, ctx);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.message.customType).toBe("goal-continuation");
		await runHandlers(handlers, "agent_settled", { type: "agent_settled" }, ctx);
		expect(sent).toHaveLength(1);
	});

	it("keeps a goal active while a provider-error retry is pending", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const notices: string[] = [];
		const ctx = await makeNotifyingCtx(notices, "thread-provider-retry-pending");
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Wait for retry recovery" }, undefined, undefined, ctx as ExtensionToolContext);

		await runHandlers(handlers, "agent_start", { type: "agent_start" }, ctx);
		await runHandlers(
			handlers,
			"agent_end",
			{ type: "agent_end", messages: [assistantMessageWithStopReason("error")], willRetry: true },
			ctx,
		);

		expect(await readGoal(storeRefFor(ctx))).toMatchObject({ status: "active" });
		expect(notices).toEqual([]);
		expect(sent).toHaveLength(0);
	});

	it("keeps persisted provider-error blocks resumable", async () => {
		const { tools, handlers } = createGoalHarness();
		const ctx = await makeCtx("thread-provider-error-resume", earnedBlockBranch());
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Survive a provider outage" }, undefined, undefined, ctx as ExtensionToolContext);

		await tools
			.get("update_goal")
			?.execute(
				"u1",
				{ status: "blocked", reason: "provider error ended the turn (retries exhausted)" },
				undefined,
				undefined,
				ctx as ExtensionToolContext,
			);
		expect((await readGoal(storeRefFor(ctx)))?.status).toBe("blocked");

		await runHandlers(
			handlers,
			"input",
			{ type: "input", inputId: "provider-error-resume", text: "keep going", source: "interactive" },
			ctx,
		);
		await runHandlers(
			handlers,
			"input_disposition",
			{ type: "input_disposition", inputId: "provider-error-resume", disposition: "started" },
			ctx,
		);

		expect(await readGoal(storeRefFor(ctx))).toMatchObject({ status: "active" });
	});

	it("leaves a user-interrupted goal blocked when the user sends a new message", async () => {
		const { tools, handlers } = createGoalHarness();
		const ctx = await makeCtx("thread-user-abort-no-resume");
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Stay stopped" }, undefined, undefined, ctx as ExtensionToolContext);

		await runHandlers(handlers, "agent_start", { type: "agent_start" }, ctx);
		await runHandlers(
			handlers,
			"agent_end",
			{
				type: "agent_end",
				messages: [assistantMessageWithStopReason("aborted")],
				aborted: true,
				abortSource: "user",
				willRetry: false,
			},
			ctx,
		);

		await runHandlers(
			handlers,
			"input",
			{ type: "input", inputId: "user-abort-no-resume", text: "hello", source: "interactive" },
			ctx,
		);
		await runHandlers(
			handlers,
			"input_disposition",
			{ type: "input_disposition", inputId: "user-abort-no-resume", disposition: "started" },
			ctx,
		);

		expect(await readGoal(storeRefFor(ctx))).toMatchObject({
			status: "blocked",
			blockedReason: "user interrupted the turn",
		});
	});

	it("preserves the user-abort block reason", async () => {
		const { tools, handlers } = createGoalHarness();
		const ctx = await makeCtx("thread-user-abort-provider-guard");
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Allow interruption" }, undefined, undefined, ctx as ExtensionToolContext);

		await runHandlers(handlers, "agent_start", { type: "agent_start" }, ctx);
		await runHandlers(
			handlers,
			"agent_end",
			{
				type: "agent_end",
				messages: [assistantMessageWithStopReason("aborted")],
				aborted: true,
				abortSource: "user",
				willRetry: false,
			},
			ctx,
		);

		expect(await readGoal(storeRefFor(ctx))).toMatchObject({
			status: "blocked",
			blockedReason: "user interrupted the turn",
		});
	});

	it("keeps a provenance-free aborted turn active for provider recovery", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const ctx = await makeCtx("thread-system-abort-provider-guard");
		await tools
			.get("create_goal")
			?.execute(
				"c1",
				{ objective: "Recover from provider aborts" },
				undefined,
				undefined,
				ctx as ExtensionToolContext,
			);

		await runHandlers(handlers, "agent_start", { type: "agent_start" }, ctx);
		await runHandlers(
			handlers,
			"agent_end",
			{
				type: "agent_end",
				messages: [assistantMessageWithStopReason("aborted")],
				aborted: true,
				willRetry: false,
			},
			ctx,
		);

		expect(await readGoal(storeRefFor(ctx))).toMatchObject({ status: "active" });
		expect(sent).toHaveLength(0);
		await runHandlers(handlers, "agent_settled", { type: "agent_settled" }, ctx);
		expect(sent).toHaveLength(1);
	});

	it("cancels staged provider recovery when a user joins before settlement", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const ctx = await makeCtx("thread-provider-late-user");
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Wait for the provider" }, undefined, undefined, ctx as ExtensionToolContext);
		await runHandlers(handlers, "agent_start", { type: "agent_start" }, ctx);
		await runHandlers(
			handlers,
			"agent_end",
			{
				type: "agent_end",
				messages: [assistantMessageWithStopReason("aborted")],
				aborted: true,
				willRetry: false,
			},
			ctx,
		);
		await runHandlers(
			handlers,
			"input",
			{ type: "input", inputId: "late-user", text: "retry", source: "interactive" },
			ctx,
		);
		await runHandlers(
			handlers,
			"input_disposition",
			{ type: "input_disposition", inputId: "late-user", disposition: "started" },
			ctx,
		);
		await runHandlers(handlers, "agent_settled", { type: "agent_settled" }, ctx);
		expect(sent).toHaveLength(0);
	});

	it("rejects update_goal complete while todo tasks remain open, naming them", async () => {
		const { tools } = createGoalHarness();
		const ctx = await makeCtx("thread-todo-open", [
			todoStateEntry([
				{
					name: "Build",
					tasks: [
						{ content: "write tests", status: "completed" },
						{ content: "ship the fix", status: "pending" },
						{ content: "run QA", status: "in_progress" },
					],
				},
			]),
		]);
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Ship gated" }, undefined, undefined, ctx as ExtensionToolContext);

		await expect(
			tools
				.get("update_goal")
				?.execute("u1", { status: "complete" }, undefined, undefined, ctx as ExtensionToolContext),
		).rejects.toThrow(/open todo task/i);
		await expect(
			tools
				.get("update_goal")
				?.execute("u2", { status: "complete" }, undefined, undefined, ctx as ExtensionToolContext),
		).rejects.toThrow(/"ship the fix", "run QA"/);
		expect((await readGoal(storeRefFor(ctx)))?.status).toBe("active");
	});

	it("allows update_goal complete when every todo task is terminal", async () => {
		const { tools } = createGoalHarness();
		const ctx = await makeCtx("thread-todo-done", [
			todoStateEntry([
				{
					name: "Build",
					tasks: [
						{ content: "write tests", status: "completed" },
						{ content: "optional polish", status: "abandoned" },
					],
				},
			]),
		]);
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Ship done" }, undefined, undefined, ctx as ExtensionToolContext);
		await tools
			.get("update_goal")
			?.execute("u1", { status: "complete" }, undefined, undefined, ctx as ExtensionToolContext);
		expect((await readGoal(storeRefFor(ctx)))?.status).toBe("complete");
	});

	it("allows update_goal complete when no todo list exists", async () => {
		const { tools } = createGoalHarness();
		const ctx = await makeCtx("thread-todo-none");
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Ship untracked" }, undefined, undefined, ctx as ExtensionToolContext);
		await tools
			.get("update_goal")
			?.execute("u1", { status: "complete" }, undefined, undefined, ctx as ExtensionToolContext);
		expect((await readGoal(storeRefFor(ctx)))?.status).toBe("complete");
	});

	it("still allows update_goal blocked while todo tasks remain open", async () => {
		const { tools } = createGoalHarness();
		const ctx = await makeCtx("thread-todo-blocked", [
			...earnedBlockBranch(),
			todoStateEntry([{ name: "Build", tasks: [{ content: "ship the fix", status: "pending" }] }]),
		]);
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Blockable" }, undefined, undefined, ctx as ExtensionToolContext);
		await tools
			.get("update_goal")
			?.execute(
				"u1",
				{ status: "blocked", reason: "Waiting on an external decision" },
				undefined,
				undefined,
				ctx as ExtensionToolContext,
			);
		expect((await readGoal(storeRefFor(ctx)))?.status).toBe("blocked");
	});

	it("gates on the latest todo state in the branch", async () => {
		const { tools } = createGoalHarness();
		const ctx = await makeCtx("thread-todo-latest", [
			todoStateEntry([{ name: "Build", tasks: [{ content: "ship the fix", status: "pending" }] }]),
			todoStateEntry([{ name: "Build", tasks: [{ content: "ship the fix", status: "completed" }] }]),
		]);
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Ship latest" }, undefined, undefined, ctx as ExtensionToolContext);
		await tools
			.get("update_goal")
			?.execute("u1", { status: "complete" }, undefined, undefined, ctx as ExtensionToolContext);
		expect((await readGoal(storeRefFor(ctx)))?.status).toBe("complete");
	});

	it("resumes a completed goal through /goal and queues a continuation", async () => {
		const notices: string[] = [];
		const { tools, commands, sent, continuationQueued } = createGoalHarness();
		const ctx = await makeNotifyingCtx(notices, "thread-command-resume-complete");
		const ref = storeRefFor(ctx);
		await tools
			.get("create_goal")
			?.execute(
				"c1",
				{ objective: "Resume through the command" },
				undefined,
				undefined,
				ctx as ExtensionToolContext,
			);
		await tools
			.get("update_goal")
			?.execute("u1", { status: "complete" }, undefined, undefined, ctx as ExtensionToolContext);
		const completed = await readGoal(ref);

		await commands.get("goal")?.handler("resume", ctx);

		const resumed = await readGoal(ref);
		expect(resumed).toMatchObject({ id: completed?.id, status: "active" });
		expect(resumed?.completedAt).toBeUndefined();
		expect(resumed?.lastStartedAt).toBeGreaterThan(completed?.updatedAt ?? 0);
		await continuationQueued;
		expect(await readGoal(ref)).toMatchObject({ status: "active", consecutiveContinuations: 1 });
		expect(sent.map((entry) => entry.message.customType)).toEqual(["goal-continuation"]);
		expect(notices).not.toContain("illegal goal transition: complete -> active");
	});

	it("renders a live elapsed footer segment while a goal is actively pursued", async () => {
		const statuses: Array<string | undefined> = [];
		const { tools, commands } = createGoalHarness();
		const ctx = await makeUiCtx((key, text) => {
			if (key === "goal") statuses.push(text);
		});

		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Ship it live" }, undefined, undefined, ctx as ExtensionToolContext);
		// The ticker syncs immediately on the active goal, so the footer already
		// carries the parenthesized live elapsed time rather than a frozen label.
		expect(statuses.at(-1)).toBe("Pursuing goal (0s)");

		// Clearing stops the ticker interval and wipes the footer segment.
		await commands.get("goal")?.handler("clear", ctx);
		expect(statuses.at(-1)).toBeUndefined();
	});
});

function textOf(result: { content?: Array<{ type: string; text?: string }> } | undefined): string {
	return result?.content?.find((part) => part.type === "text")?.text ?? "";
}

describe("goal extension reload does not auto-start a stopped agent", () => {
	it("does not queue a continuation on session_start reason 'reload' for a blocked goal", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const ctx = await makeCtx("thread-reload-noop", earnedBlockBranch());
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Keep going" }, undefined, undefined, ctx as ExtensionToolContext);
		await tools
			.get("update_goal")
			?.execute(
				"u1",
				{ status: "blocked", reason: "user interrupted the turn" },
				undefined,
				undefined,
				ctx as ExtensionToolContext,
			);

		await runHandlers(handlers, "session_start", { type: "session_start", reason: "reload" }, ctx);

		expect(sent).toHaveLength(0);
		expect((await readGoal(storeRefFor(ctx)))?.status).toBe("blocked");
	});

	it("still queues a continuation on session_start reason 'startup'", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const ctx = await makeCtx("thread-startup-cont");
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Keep going" }, undefined, undefined, ctx as ExtensionToolContext);

		await runHandlers(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);

		expect(sent).toHaveLength(1);
		expect(sent[0]?.message.customType).toBe("goal-continuation");
	});

	it("still queues a continuation on session_start reason 'resume'", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const ctx = await makeCtx("thread-resume-cont");
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Keep going" }, undefined, undefined, ctx as ExtensionToolContext);

		await runHandlers(handlers, "session_start", { type: "session_start", reason: "resume" }, ctx);

		expect(sent).toHaveLength(1);
		expect(sent[0]?.message.customType).toBe("goal-continuation");
	});
});

describe("goal extension resume-on-restart prompt (codex parity)", () => {
	async function makeSelectingCtx(
		prompts: string[],
		choice: (options: string[]) => string | undefined,
		threadId: string,
		branchEntries: SessionEntry[] = [],
	): Promise<ExtensionContext> {
		const base = await makeCtx(threadId, branchEntries);
		return {
			...base,
			hasUI: true,
			ui: {
				notify: () => {},
				select: async (prompt: string, options: string[]) => {
					prompts.push(prompt);
					return choice(options);
				},
				setStatus: () => {},
			},
			isProjectTrusted: () => true,
		} as unknown as ExtensionContext;
	}

	it("prompts to resume a blocked goal on session_start reason 'resume'", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const prompts: string[] = [];
		const ctx = await makeSelectingCtx(
			prompts,
			(options) => options[0],
			"thread-blocked-resume",
			earnedBlockBranch(),
		);
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Finish the migration" }, undefined, undefined, ctx as ExtensionToolContext);
		await tools
			.get("update_goal")
			?.execute(
				"u1",
				{ status: "blocked", reason: "provider error" },
				undefined,
				undefined,
				ctx as ExtensionToolContext,
			);

		await runHandlers(handlers, "session_start", { type: "session_start", reason: "resume" }, ctx);

		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("Finish the migration");
		expect((await readGoal(storeRefFor(ctx)))?.status).toBe("active");
		expect(sent.map((entry) => entry.message.customType)).toEqual(["goal-continuation"]);
	});

	it("leaves a blocked goal stopped when the user declines the resume prompt", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const prompts: string[] = [];
		const ctx = await makeSelectingCtx(
			prompts,
			(options) => options[1],
			"thread-blocked-declined",
			earnedBlockBranch(),
		);
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Finish the migration" }, undefined, undefined, ctx as ExtensionToolContext);
		await tools
			.get("update_goal")
			?.execute(
				"u1",
				{ status: "blocked", reason: "provider error" },
				undefined,
				undefined,
				ctx as ExtensionToolContext,
			);

		await runHandlers(handlers, "session_start", { type: "session_start", reason: "resume" }, ctx);

		expect(prompts).toHaveLength(1);
		expect((await readGoal(storeRefFor(ctx)))?.status).toBe("blocked");
		expect(sent).toHaveLength(0);
	});

	it("does not block an RPC session switch on the stopped-goal resume prompt", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const prompts: string[] = [];
		const selectingCtx = await makeSelectingCtx(
			prompts,
			(options) => options[0],
			"thread-blocked-rpc-resume",
			earnedBlockBranch(),
		);
		const ctx = { ...selectingCtx, mode: "rpc" } as ExtensionContext;
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Finish the migration" }, undefined, undefined, ctx as ExtensionToolContext);
		await tools
			.get("update_goal")
			?.execute(
				"u1",
				{ status: "blocked", reason: "provider error" },
				undefined,
				undefined,
				ctx as ExtensionToolContext,
			);

		await runHandlers(handlers, "session_start", { type: "session_start", reason: "resume" }, ctx);

		expect(prompts).toHaveLength(0);
		expect((await readGoal(storeRefFor(ctx)))?.status).toBe("blocked");
		expect(sent).toHaveLength(0);
	});

	it("never prompts for a completed goal on resume", async () => {
		const { tools, handlers } = createGoalHarness();
		const prompts: string[] = [];
		const ctx = await makeSelectingCtx(prompts, (options) => options[0], "thread-complete-resume");
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Finish the migration" }, undefined, undefined, ctx as ExtensionToolContext);
		await tools
			.get("update_goal")
			?.execute("u1", { status: "complete" }, undefined, undefined, ctx as ExtensionToolContext);

		await runHandlers(handlers, "session_start", { type: "session_start", reason: "resume" }, ctx);

		expect(prompts).toHaveLength(0);
		expect((await readGoal(storeRefFor(ctx)))?.status).toBe("complete");
	});
});

describe("goal extension session_start migration-lite admission", () => {
	it("suppresses auto-continuation and notifies when a resumed session ends in a continuation flood", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const notices: string[] = [];
		const ctx = await makeNotifyingCtx(notices, "thread-flooded-resume", [
			userMessageEntry(),
			...goalContinuationEntries(300),
		]);
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Keep going" }, undefined, undefined, ctx as ExtensionToolContext);

		await runHandlers(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);

		expect(sent).toHaveLength(0);
		expect(notices).toContainEqual(
			"Goal auto-continuation suppressed for this resumed session (300 historical continuations). Send a message to resume.",
		);
		// Migration-lite is load-time admission only: the stored goal keeps its status untouched.
		expect((await readGoal(storeRefFor(ctx)))?.status).toBe("active");
	});

	it("queues a continuation normally when only a few trailing continuations exist", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const notices: string[] = [];
		const ctx = await makeNotifyingCtx(notices, "thread-healthy-resume", [
			userMessageEntry(),
			...goalContinuationEntries(3),
		]);
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Keep going" }, undefined, undefined, ctx as ExtensionToolContext);

		await runHandlers(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);

		expect(sent).toHaveLength(1);
		expect(sent[0]?.message.customType).toBe("goal-continuation");
		expect(notices).toEqual([]);
	});

	it("queues a continuation normally when historical continuations are followed by a real user message", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const notices: string[] = [];
		const ctx = await makeNotifyingCtx(notices, "thread-flood-then-user", [
			...goalContinuationEntries(300),
			userMessageEntry(),
		]);
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Keep going" }, undefined, undefined, ctx as ExtensionToolContext);

		await runHandlers(handlers, "session_start", { type: "session_start", reason: "resume" }, ctx);

		expect(sent).toHaveLength(1);
		expect(sent[0]?.message.customType).toBe("goal-continuation");
		expect(notices).toEqual([]);
	});

	it("resumes normally on the next clean turn after a real user prompt follows a suppressed load", async () => {
		vi.useFakeTimers();
		const { tools, handlers, sent } = createGoalHarness();
		const notices: string[] = [];
		const ctx = await makeNotifyingCtx(notices, "thread-suppressed-then-prompt", [
			userMessageEntry(),
			...goalContinuationEntries(300),
		]);
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Keep going" }, undefined, undefined, ctx as ExtensionToolContext);
		await runHandlers(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		expect(sent).toHaveLength(0);

		await runHandlers(
			handlers,
			"input",
			{ type: "input", inputId: "suppressed-resume", text: "continue", source: "interactive" },
			ctx,
		);
		await runHandlers(
			handlers,
			"input_disposition",
			{ type: "input_disposition", inputId: "suppressed-resume", disposition: "started" },
			ctx,
		);
		await runHandlers(handlers, "agent_start", { type: "agent_start" }, ctx);
		await runHandlers(
			handlers,
			"agent_end",
			{ type: "agent_end", messages: [assistantMessageWithStopReason("stop")] },
			ctx,
		);
		// The accepted user message after a suppressed load resumes the goal
		// immediately, so the post-turn user-grace path has nothing left to do.
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(GOAL_USER_GRACE_DELAY_MS);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.message.customType).toBe("goal-continuation");
		expect(await readGoal(storeRefFor(ctx))).toMatchObject({
			status: "active",
			consecutiveContinuations: 1,
		});
		vi.useRealTimers();
	});

	it("queues a continuation when the user sends a message after a suppressed flooded load", async () => {
		// Repro of the resume-stuck report: a session whose branch ends in >= GOAL_CONTINUATION_CAP
		// trailing continuations is suppressed at load (no continuation queued), and the notice says
		// "Send a message to resume." When the user then sends that message, the goal must resume
		// immediately instead of parking: the user message is the resume signal the notice promised.
		const { tools, handlers, sent } = createGoalHarness();
		const notices: string[] = [];
		const ctx = await makeNotifyingCtx(notices, "thread-suppressed-then-user-message", [
			userMessageEntry(),
			...goalContinuationEntries(300),
		]);
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Keep going" }, undefined, undefined, ctx as ExtensionToolContext);

		await runHandlers(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		expect(sent).toHaveLength(0);
		expect(notices.some((n) => n.includes("suppressed for this resumed session"))).toBe(true);

		await runHandlers(
			handlers,
			"input",
			{ type: "input", inputId: "resume-after-suppression", text: "continue", source: "interactive" },
			ctx,
		);
		await runHandlers(
			handlers,
			"input_disposition",
			{ type: "input_disposition", inputId: "resume-after-suppression", disposition: "started" },
			ctx,
		);

		expect(sent).toHaveLength(1);
		expect(sent[0]?.message.customType).toBe("goal-continuation");
	});

	it("suppresses with a notice on reload when a flooded branch parks an active goal", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const notices: string[] = [];
		const ctx = await makeNotifyingCtx(notices, "thread-flooded-reload", [
			userMessageEntry(),
			...goalContinuationEntries(300),
		]);
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Keep going" }, undefined, undefined, ctx as ExtensionToolContext);

		await runHandlers(handlers, "session_start", { type: "session_start", reason: "reload" }, ctx);

		expect(sent).toHaveLength(0);
		expect(notices).toContainEqual(
			"Goal auto-continuation suppressed for this resumed session (300 historical continuations). Send a message to resume.",
		);
		expect((await readGoal(storeRefFor(ctx)))?.status).toBe("active");
	});
});

describe("goal extension session_start legacy pi-goal migration", () => {
	async function writeLegacyGoalFile(ctx: ExtensionContext, goal: Record<string, unknown>): Promise<void> {
		const legacyDir = join(ctx.sessionManager.getSessionDir(), "extensions", "pi-goal");
		await mkdir(legacyDir, { recursive: true });
		await writeFile(
			join(legacyDir, `${encodeURIComponent(ctx.sessionManager.getSessionId())}.json`),
			`${JSON.stringify({ version: 1, goal })}\n`,
			"utf8",
		);
	}

	function legacyGoal(ctx: ExtensionContext, overrides: Record<string, unknown> = {}): Record<string, unknown> {
		return {
			id: "legacy-goal-id",
			threadId: ctx.sessionManager.getSessionId(),
			objective: "Finish the legacy goal",
			status: "budgetLimited",
			tokenBudget: 100,
			tokensUsed: 40,
			timeUsedSeconds: 8,
			createdAt: 1,
			updatedAt: 2,
			...overrides,
		};
	}

	it("imports a legacy budget-limited goal at startup and resumes it as active", async () => {
		const { handlers, sent } = createGoalHarness();
		const ctx = await makeCtx("thread-legacy-startup");
		await writeLegacyGoalFile(ctx, legacyGoal(ctx));

		await runHandlers(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);

		const migrated = await readGoal(storeRefFor(ctx));
		expect(migrated).toMatchObject({ id: "legacy-goal-id", status: "active", tokensUsed: 40 });
		expect(migrated).not.toHaveProperty("tokenBudget");
		// Migration runs before startup accounting, so the imported goal is picked up this session.
		expect(sent).toHaveLength(1);
		expect(sent[0]?.message.customType).toBe("goal-continuation");
	});

	it("keeps an existing current goal instead of the legacy file", async () => {
		const { tools, handlers } = createGoalHarness();
		const ctx = await makeCtx("thread-legacy-current-wins");
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Current goal" }, undefined, undefined, ctx as ExtensionToolContext);
		const current = await readGoal(storeRefFor(ctx));
		await writeLegacyGoalFile(ctx, legacyGoal(ctx));

		await runHandlers(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);

		// The current goal keeps its identity and objective; only ordinary continuation
		// bookkeeping may advance. The legacy goal is never imported over it.
		expect(await readGoal(storeRefFor(ctx))).toMatchObject({
			id: current?.id,
			objective: "Current goal",
			status: "active",
			tokensUsed: 0,
		});
		expect((await readGoal(storeRefFor(ctx)))?.id).not.toBe("legacy-goal-id");
	});

	it("starts cleanly when no legacy file exists", async () => {
		const { handlers, sent } = createGoalHarness();
		const ctx = await makeCtx("thread-legacy-absent");

		await runHandlers(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);

		expect(await readGoal(storeRefFor(ctx))).toBeNull();
		expect(sent).toHaveLength(0);
	});
});

function userMessageEntry(): SessionEntry {
	return {
		type: "message",
		message: {
			role: "user",
			content: [{ type: "text", text: "a real user message" }],
			timestamp: Date.now(),
		},
	} as unknown as SessionEntry;
}

function goalContinuationEntries(count: number): SessionEntry[] {
	return Array.from({ length: count }, () => ({
		type: "custom_message",
		customType: "goal-continuation",
		content: "continue the goal",
		display: false,
	})) as unknown as SessionEntry[];
}

describe("goal extension session_abort blocks an active goal outside an agent run", () => {
	it("blocks an active goal when session_abort fires (abort during retry backoff or queued continuation)", async () => {
		const { tools, handlers, sent } = createGoalHarness();
		const ctx = await makeCtx("thread-session-abort-gap");
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Keep going" }, undefined, undefined, ctx as ExtensionToolContext);
		// Simulate the gap case: agent_end fired earlier (error/retry), goal is still active,
		// then user aborts outside an active run -> session_abort fires.
		await runHandlers(handlers, "agent_start", { type: "agent_start" }, ctx);
		await runHandlers(
			handlers,
			"agent_end",
			{ type: "agent_end", messages: [assistantMessageWithStopReason("error")] },
			ctx,
		);
		expect((await readGoal(storeRefFor(ctx)))?.status).toBe("active");

		await runHandlers(handlers, "session_abort", { type: "session_abort" }, ctx);

		const goal = await readGoal(storeRefFor(ctx));
		expect(goal?.status).toBe("blocked");
		expect(goal?.blockedReason).toBeTruthy();
		expect(sent).toHaveLength(0);
	});

	it("does not block a goal that is already blocked or complete on session_abort", async () => {
		const { tools, handlers } = createGoalHarness();
		const ctx = await makeCtx("thread-session-abort-already-blocked", earnedBlockBranch());
		await tools
			.get("create_goal")
			?.execute("c1", { objective: "Done waiting" }, undefined, undefined, ctx as ExtensionToolContext);
		await tools
			.get("update_goal")
			?.execute(
				"u1",
				{ status: "blocked", reason: "Already blocked" },
				undefined,
				undefined,
				ctx as ExtensionToolContext,
			);

		await runHandlers(handlers, "session_abort", { type: "session_abort" }, ctx);

		const goal = await readGoal(storeRefFor(ctx));
		expect(goal?.status).toBe("blocked");
		expect(goal?.blockedReason).toBe("Already blocked");
	});

	it("does nothing on session_abort when there is no goal", async () => {
		const { handlers } = createGoalHarness();
		const ctx = await makeCtx("thread-session-abort-no-goal");

		await runHandlers(handlers, "session_abort", { type: "session_abort" }, ctx);

		expect(await readGoal(storeRefFor(ctx))).toBeNull();
	});
});

async function runHandlers(
	handlers: Map<string, Handler[]>,
	event: string,
	payload: unknown,
	ctx: ExtensionContext,
): Promise<void> {
	for (const handler of handlers.get(event) ?? []) {
		await handler(payload, ctx);
	}
}

function assistantMessageWithStopReason(stopReason: "aborted" | "error" | "stop"): AgentMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		api: "faux",
		provider: "faux",
		model: "faux",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		errorMessage:
			stopReason === "aborted"
				? "Operation aborted"
				: stopReason === "error"
					? "429 usage limit reached"
					: undefined,
		timestamp: Date.now(),
	};
}
