#!/usr/bin/env node

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";

const workflow = parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));

const EVENT_TEST = String.raw`github\.event_name\s*(==|!=)\s*'([a-z_]+)'`;
const CONTEXT = String.raw`github\.(ref|sha)`;

/**
 * Evaluate the expression shapes the CI concurrency block may use, for one event:
 * - `${{ github.event_name == '<event>' }}` (or `!=`), a boolean;
 * - `<prefix>${{ github.<ref|sha> }}` or `<prefix>${{ github.event_name == '<event>' && github.<ref|sha> || github.<ref|sha> }}`,
 *   a group name. The prefix may contain `${{ github.workflow }}`, which is the caller's workflow name when another
 *   workflow calls ci.yml (senpi#3957).
 * Anything else fails, so a new shape has to be taught here instead of being guessed at.
 * @param {unknown} value
 * @param {{event: string, ref: string, sha: string, workflow?: string}} run
 */
function evaluate(value, run) {
	if (typeof value === "boolean") return value;
	const workflowName = (run.workflow ?? "CI").replace(/[^\w-]/g, "_");
	const text = String(value).replace(/\$\{\{\s*github\.workflow\s*\}\}/g, workflowName);
	const eventTest = (operator, event) => (operator === "==" ? run.event === event : run.event !== event);
	const boolean = new RegExp(String.raw`^\$\{\{\s*${EVENT_TEST}\s*\}\}$`).exec(text);
	if (boolean) return eventTest(boolean[1], boolean[2]);
	const checkpoint = new RegExp(
		String.raw`^([\w-]*)\$\{\{\s*\(${EVENT_TEST}\s*\|\|\s*${EVENT_TEST}\)\s*&&\s*'([\w-]+)'\s*\|\|\s*${CONTEXT}\s*\}\}$`,
	).exec(text);
	if (checkpoint) {
		const [, prefix, op1, event1, op2, event2, name, context] = checkpoint;
		return prefix + (eventTest(op1, event1) || eventTest(op2, event2) ? name : run[context]);
	}
	const plain = new RegExp(String.raw`^([\w-]*)\$\{\{\s*${CONTEXT}\s*\}\}$`).exec(text);
	if (plain) return plain[1] + run[plain[2]];
	const ternary = new RegExp(String.raw`^([\w-]*)\$\{\{\s*${EVENT_TEST}\s*&&\s*${CONTEXT}\s*\|\|\s*${CONTEXT}\s*\}\}$`).exec(text);
	assert.ok(ternary, `unsupported concurrency expression: ${text}`);
	const [, prefix, operator, event, whenTrue, whenFalse] = ternary;
	return prefix + run[eventTest(operator, event) ? whenTrue : whenFalse];
}

const mainPush = (sha) => ({ event: "push", ref: "refs/heads/main", sha });
const LABEL_WORKFLOW = "CI full set (run-full-ci label)";
const pullRequest = (sha, workflow = LABEL_WORKFLOW) => ({ event: "pull_request", ref: "refs/pull/7/merge", sha, workflow });

describe("CI concurrency (senpi#2960)", () => {
	// senpi#7910 (was senpi#2960's one group per commit): the hosted pool cannot run every main commit, so a newer push
	// replaces a main run still waiting in the queue, while a started run is never cancelled.
	it("gives main pushes one group that never cancels a started run, and keeps hotfix branches apart", () => {
		assert.deepEqual(workflow.on.push, { branches: ["main", "hotfix/v*"] });
		const { group, "cancel-in-progress": cancel } = workflow.concurrency;
		assert.equal(evaluate(group, mainPush("c1")), evaluate(group, mainPush("c2")));
		assert.equal(evaluate(cancel, mainPush("c1")), false);
		const hotfix = { event: "push", ref: "refs/heads/hotfix/v1", sha: "c1" };
		assert.notEqual(evaluate(group, hotfix), evaluate(group, mainPush("c1")));
	});

	it("runs on a pull request only when the run-full-ci label workflow calls it (senpi#4968)", () => {
		assert.deepEqual(Object.keys(workflow.on).sort(), ["push", "schedule", "workflow_call", "workflow_dispatch"]);
	});

	it("keeps one group per labelled pull request, so a newer push or restack still cancels the superseded run", () => {
		const { group, "cancel-in-progress": cancel } = workflow.concurrency;
		assert.equal(evaluate(group, pullRequest("p1")), evaluate(group, pullRequest("p2")));
		assert.equal(evaluate(cancel, pullRequest("p1")), true);
	});

	// senpi#7914: a main push never replaces the scheduled or dispatched checkpoint run, and checkpoints queue behind
	// each other instead of cancelling a started one.
	it("keeps the checkpoint run in its own group that main pushes never replace", () => {
		const { group, "cancel-in-progress": cancel } = workflow.concurrency;
		const checkpoint = (event, sha) => ({ event, ref: "refs/heads/main", sha });
		assert.deepEqual(workflow.on.schedule, [{ cron: "*/30 * * * *" }]);
		assert.equal(evaluate(group, checkpoint("schedule", "c1")), evaluate(group, checkpoint("workflow_dispatch", "c2")));
		assert.notEqual(evaluate(group, checkpoint("schedule", "c1")), evaluate(group, mainPush("c1")));
		assert.equal(evaluate(cancel, checkpoint("schedule", "c1")), false);
	});

	it("never shares a group between a labelled pull request run and a main push run", () => {
		const { group } = workflow.concurrency;
		assert.notEqual(evaluate(group, pullRequest("c1")), evaluate(group, mainPush("c1")));
	});
});
