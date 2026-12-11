import { describe, expect, it } from "vitest";
import { buildUsageReport, formatUsageReport } from "../../src/core/extensions/builtin/usage-report/report.ts";
import type { SessionEntry } from "../../src/core/session-manager.ts";

let seq = 0;
function entry(message: Record<string, unknown>): SessionEntry {
	seq += 1;
	return {
		type: "message",
		id: `e${seq}`,
		parentId: null,
		timestamp: new Date(seq).toISOString(),
		message: { timestamp: seq, ...message },
	} as unknown as SessionEntry;
}

function assistant(totalTokens: number, cost: number, toolCalls: Array<{ id: string; name: string; path?: string }>) {
	return entry({
		role: "assistant",
		content: toolCalls.map((call) => ({
			type: "toolCall",
			id: call.id,
			name: call.name,
			arguments: call.path ? { path: call.path } : {},
		})),
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens, cost: { total: cost } },
	});
}

function toolResult(id: string, name: string, text: string, isError = false) {
	return entry({ role: "toolResult", toolCallId: id, toolName: name, isError, content: [{ type: "text", text }] });
}

function user(text: string) {
	return entry({ role: "user", content: [{ type: "text", text }] });
}

const SKILL_PROMPT =
	'The user explicitly invoked the "pdf" skill. Follow the instructions in <skill-instruction> as binding for this request, while respecting higher-priority instructions.\n\n<skill-instruction name="pdf" location="/s/pdf/SKILL.md">\nReferences are relative to /s/pdf.\n\nbody\n</skill-instruction>\n\n<user-request>\nmake a pdf\n</user-request>';

describe("usage report", () => {
	it("charges each tool call the assistant call that consumed its result, split across the results it consumed", () => {
		const report = buildUsageReport([
			user("go"),
			assistant(100, 0.1, [
				{ id: "a", name: "bash" },
				{ id: "b", name: "read", path: "/x.ts" },
			]),
			toolResult("a", "bash", "12345", true),
			toolResult("b", "read", "123"),
			assistant(400, 0.4, []),
		]);

		expect(report.total).toEqual({ assistantCalls: 2, tokens: 500, cost: 0.5 });
		expect(report.tools.get("bash")).toEqual({ calls: 1, errors: 1, resultChars: 5, tokens: 200, cost: 0.2 });
		expect(report.tools.get("read")).toEqual({ calls: 1, errors: 0, resultChars: 3, tokens: 200, cost: 0.2 });
	});

	it("charges a skill the assistant calls from its load until the next user message", () => {
		const report = buildUsageReport([
			user(SKILL_PROMPT),
			assistant(10, 0.01, [{ id: "r", name: "read", path: "/s/review/SKILL.md" }]),
			toolResult("r", "read", "skill body"),
			assistant(20, 0.02, []),
			user("thanks"),
			assistant(1000, 1, []),
		]);

		expect(report.skills.get("pdf")).toEqual({ calls: 1, errors: 0, resultChars: 0, tokens: 30, cost: 0.03 });
		expect(report.skills.get("review")).toEqual({ calls: 1, errors: 0, resultChars: 0, tokens: 20, cost: 0.02 });
	});

	it("formats rows by cost, highest first", () => {
		const text = formatUsageReport(
			buildUsageReport([
				user("go"),
				assistant(1, 0.001, [
					{ id: "a", name: "bash" },
					{ id: "b", name: "grep" },
				]),
				toolResult("a", "bash", "x"),
				assistant(3, 0.003, [{ id: "b", name: "grep" }]),
				toolResult("b", "grep", "y"),
				assistant(9, 0.009, []),
			]),
		);
		expect(text.indexOf("grep")).toBeLessThan(text.indexOf("bash"));
	});
});
