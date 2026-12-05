// D-48: MCP prompt commands complete their arguments through completion/complete
// (only when the server declares `completions`), accept arguments inline, and
// fall back to the dialogs for arguments not typed.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerMcpPromptCommands } from "../../src/core/extensions/builtin/mcp/prompts.ts";
import { getMcpService, resetMcpServiceForTests } from "../../src/core/extensions/builtin/mcp/service.ts";
import { attach, awaitMcpPromptRegistration, capturingPi, mcpRoot } from "./fixtures/register-call.ts";
import { cleanupRoots, setConfig, stdioServer, waitForCondition } from "./fixtures/service-lifecycle.ts";

const cleanupTasks: Array<() => Promise<void>> = [];

beforeEach(() => {
	resetMcpServiceForTests();
});

afterEach(async () => {
	vi.useRealTimers();
	await getMcpService().dispose("quit");
	resetMcpServiceForTests();
	await cleanupRoots(cleanupTasks);
});

interface PromptCommand {
	handler: (args: string, ctx: never) => Promise<void>;
	getArgumentCompletions?: (prefix: string) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
}

interface LoggedRequest {
	method: string;
	params?: Record<string, unknown>;
}

async function codeReviewCommand(slug: string, flags: string[]): Promise<{ command: PromptCommand; log: string }> {
	const root = mcpRoot(slug, cleanupTasks);
	const log = join(root.agentDir, "requests.jsonl");
	setConfig(root, { fx: stdioServer(["--tools", "1", "--code-review-prompt", "--request-log", log, ...flags]) });
	const registration = awaitMcpPromptRegistration("fx", "code_review");
	await attach(root, capturingPi());
	await registration;
	const commands = new Map<string, PromptCommand>();
	registerMcpPromptCommands(
		{ registerCommand: (name: string, options: PromptCommand) => commands.set(name, options) } as never,
		getMcpService().getMcpPromptServers(),
	);
	const command = commands.get("mcp:fx:code_review");
	if (!command) throw new Error("code_review command missing");
	return { command, log };
}

function completionRequests(log: string): Array<Record<string, unknown> | undefined> {
	if (!existsSync(log)) return [];
	return readFileSync(log, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as LoggedRequest)
		.filter((request) => request.method === "completion/complete")
		.map((request) => request.params);
}

describe("mcp prompt argument completion (D-48)", () => {
	it("completes the first argument with ref/prompt and the partial value", async () => {
		const { command, log } = await codeReviewCommand("completion-first", ["--completions"]);

		const items = await command.getArgumentCompletions?.("py");

		const requests = completionRequests(log);
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			ref: { type: "ref/prompt", name: "code_review" },
			argument: { name: "language", value: "py" },
		});
		expect(items?.map((item) => item.label)).toEqual(["python", "pytorch"]);
	});

	it("completes a later argument with the earlier ones in context.arguments", async () => {
		const { command, log } = await codeReviewCommand("completion-second", ["--completions"]);

		const items = await command.getArgumentCompletions?.("python fla");

		const requests = completionRequests(log);
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			ref: { type: "ref/prompt", name: "code_review" },
			argument: { name: "framework", value: "fla" },
		});
		expect((requests[0]?.context as { arguments?: unknown } | undefined)?.arguments).toEqual({ language: "python" });
		expect(items).toEqual([{ value: "python flask", label: "flask" }]);
	});

	it("never sends completion/complete to a server without the completions capability", async () => {
		const { command, log } = await codeReviewCommand("completion-no-capability", []);

		const items = await command.getArgumentCompletions?.("py");

		expect(items ?? []).toEqual([]);
		expect(completionRequests(log)).toEqual([]);
	});

	it("resolves empty after 2000 ms when the server never answers", async () => {
		const { command } = await codeReviewCommand("completion-timeout", ["--completions-never-answer"]);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

		let settled = false;
		const pending = Promise.resolve(command.getArgumentCompletions?.("py")).then((items) => {
			settled = true;
			return items;
		});
		await vi.advanceTimersByTimeAsync(1_999);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);

		expect((await pending) ?? []).toEqual([]);
	});

	it("shares an identical in-flight request and aborts it on a newer keystroke", async () => {
		const { command, log } = await codeReviewCommand("completion-supersede", ["--completions-never-answer"]);

		const first = command.getArgumentCompletions?.("p");
		const duplicate = command.getArgumentCompletions?.("p");
		void command.getArgumentCompletions?.("py");

		expect((await first) ?? []).toEqual([]);
		expect((await duplicate) ?? []).toEqual([]);
		await waitForCondition(() => completionRequests(log).length >= 2, 5_000);
		expect(
			completionRequests(log).map((params) => (params?.argument as { value?: string } | undefined)?.value),
		).toEqual(["p", "py"]);
	});

	it("takes arguments inline and asks only for the ones not typed", async () => {
		const { command } = await codeReviewCommand("completion-inline", ["--completions"]);
		const prompts: string[] = [];
		let editorText = "";
		const ctx = (answers: string[]) =>
			({
				ui: {
					input: async (title: string) => {
						prompts.push(title);
						return answers.shift();
					},
					notify: () => undefined,
					setEditorText: (text: string) => {
						editorText = text;
					},
				},
			}) as never;

		await command.handler('python "flask app"', ctx([]));
		expect(editorText).toBe("Review python flask app");
		expect(prompts).toEqual([]);

		await command.handler("go", ctx(["gin"]));
		expect(editorText).toBe("Review go gin");
		expect(prompts).toHaveLength(1);
	});
});
