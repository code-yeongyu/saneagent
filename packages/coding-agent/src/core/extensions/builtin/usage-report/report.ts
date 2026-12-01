import { basename, dirname } from "node:path";
import type { SessionEntry } from "../../../session-manager.ts";
import { parseSkillBlock } from "../../../skill-invocation.ts";

export interface UsageBucket {
	calls: number;
	errors: number;
	resultChars: number;
	tokens: number;
	cost: number;
}

export interface UsageReport {
	total: { assistantCalls: number; tokens: number; cost: number };
	tools: Map<string, UsageBucket>;
	skills: Map<string, UsageBucket>;
}

function bucket(map: Map<string, UsageBucket>, name: string): UsageBucket {
	let found = map.get(name);
	if (!found) {
		found = { calls: 0, errors: 0, resultChars: 0, tokens: 0, cost: 0 };
		map.set(name, found);
	}
	return found;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let text = "";
	for (const block of content) {
		if (block && typeof block === "object" && "text" in block && typeof block.text === "string") text += block.text;
	}
	return text;
}

/**
 * Folds a session branch into per-tool and per-skill usage.
 *
 * A tool call costs the assistant call that read its result: that request's tokens and cost, split evenly across the
 * results it consumed. A skill costs every assistant call from its load (an explicit `/skill:` invocation or a `read`
 * of its `SKILL.md`) until the next user message; skills active together each carry the full amount.
 */
export function buildUsageReport(entries: readonly SessionEntry[]): UsageReport {
	const report: UsageReport = {
		total: { assistantCalls: 0, tokens: 0, cost: 0 },
		tools: new Map(),
		skills: new Map(),
	};
	let pendingResults: string[] = [];
	let activeSkills = new Set<string>();

	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const message = entry.message;

		if (message.role === "user") {
			activeSkills = new Set(parseSkillBlock(textOf(message.content))?.skills.map((skill) => skill.name) ?? []);
			for (const name of activeSkills) bucket(report.skills, name).calls += 1;
			continue;
		}

		if (message.role === "toolResult") {
			const tool = bucket(report.tools, message.toolName);
			tool.calls += 1;
			if (message.isError) tool.errors += 1;
			tool.resultChars += textOf(message.content).length;
			pendingResults.push(message.toolName);
			continue;
		}

		if (message.role !== "assistant") continue;
		const tokens = message.usage?.totalTokens ?? 0;
		const cost = message.usage?.cost?.total ?? 0;
		report.total.assistantCalls += 1;
		report.total.tokens += tokens;
		report.total.cost += cost;
		for (const name of pendingResults) {
			const tool = bucket(report.tools, name);
			tool.tokens += tokens / pendingResults.length;
			tool.cost += cost / pendingResults.length;
		}
		pendingResults = [];
		for (const name of activeSkills) {
			const skill = bucket(report.skills, name);
			skill.tokens += tokens;
			skill.cost += cost;
		}
		for (const block of message.content) {
			if (block.type !== "toolCall" || block.name !== "read") continue;
			const path = block.arguments?.path;
			if (typeof path !== "string" || basename(path) !== "SKILL.md") continue;
			const name = basename(dirname(path));
			bucket(report.skills, name).calls += 1;
			activeSkills.add(name);
		}
	}
	return report;
}

function formatRows(title: string, map: Map<string, UsageBucket>, withResults: boolean): string[] {
	if (map.size === 0) return [];
	const rows = [...map.entries()].sort((a, b) => b[1].cost - a[1].cost || a[0].localeCompare(b[0]));
	return [
		"",
		title,
		...rows.map(([name, row]) => {
			const results = withResults ? `, ${row.errors} errors, ${row.resultChars.toLocaleString()} result chars` : "";
			return `  ${name}: ${row.calls} calls${results}, ${Math.round(row.tokens).toLocaleString()} tokens, $${row.cost.toFixed(4)}`;
		}),
	];
}

export function formatUsageReport(report: UsageReport): string {
	const { total } = report;
	return [
		`Session usage: ${total.assistantCalls} assistant calls, ${total.tokens.toLocaleString()} tokens, $${total.cost.toFixed(4)}`,
		...formatRows("By tool (charged the assistant call that read the result):", report.tools, true),
		...formatRows("By skill (assistant calls from load until the next user message):", report.skills, false),
	].join("\n");
}
