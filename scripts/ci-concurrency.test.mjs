#!/usr/bin/env node

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";

const readWorkflow = (file) => parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"));
const workflow = readWorkflow("ci.yml");

const TOKEN = /\s*(\(|\)|,|&&|\|\||==|!=|'[^']*'|[A-Za-z_][\w.]*)/y;

/**
 * Evaluate one GitHub expression with the subset the CI concurrency block uses: string literals, `github.<event_name|
 * ref|sha|workflow|event.pull_request.number>`, `==`, `!=`, `&&`, `||` (value-returning, as in Actions), parentheses and
 * `format()`.
 * `github.workflow` is the caller's workflow name when another workflow calls ci.yml (senpi#3957). Anything else
 * fails, so a new construct has to be taught here instead of being guessed at.
 * @param {string} source
 * @param {Record<string, string>} context
 */
function evaluateExpression(source, context) {
	const tokens = [];
	TOKEN.lastIndex = 0;
	while (TOKEN.lastIndex < source.trimEnd().length) {
		const match = TOKEN.exec(source);
		assert.ok(match, `unsupported concurrency expression: ${source}`);
		tokens.push(match[1]);
	}
	let at = 0;
	const take = (expected) => {
		assert.equal(tokens[at], expected, `unsupported concurrency expression: ${source}`);
		at++;
	};
	const primary = () => {
		const token = tokens[at++];
		if (token === "(") {
			const value = or();
			take(")");
			return value;
		}
		if (token.startsWith("'")) return token.slice(1, -1);
		if (token === "format") {
			take("(");
			const args = [or()];
			while (tokens[at] === ",") {
				at++;
				args.push(or());
			}
			take(")");
			return String(args[0]).replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index) + 1]));
		}
		assert.ok(Object.hasOwn(context, token), `unsupported concurrency expression: ${source}`);
		return context[token];
	};
	const comparison = () => {
		const left = primary();
		if (tokens[at] !== "==" && tokens[at] !== "!=") return left;
		const operator = tokens[at++];
		return operator === "==" ? left === primary() : left !== primary();
	};
	const and = () => {
		let value = comparison();
		while (tokens[at] === "&&") {
			at++;
			const right = comparison();
			value = value ? right : value;
		}
		return value;
	};
	const or = () => {
		let value = and();
		while (tokens[at] === "||") {
			at++;
			const right = and();
			value = value ? value : right;
		}
		return value;
	};
	const value = or();
	assert.equal(at, tokens.length, `unsupported concurrency expression: ${source}`);
	return value;
}

/**
 * Evaluate a concurrency value for one run: a whole `${{ ... }}` keeps its type (a boolean for cancel-in-progress);
 * text around `${{ ... }}` segments makes a group name.
 * @param {unknown} value
 * @param {{event: string, ref: string, sha: string, workflow?: string, pr?: string}} run
 */
function evaluate(value, run) {
	if (typeof value === "boolean") return value;
	const context = {
		"github.event_name": run.event,
		"github.ref": run.ref,
		"github.sha": run.sha,
		// Absent outside a pull request; empty is falsy for `||` exactly like Actions' null.
		"github.event.pull_request.number": run.pr ?? "",
		"github.workflow": (run.workflow ?? "CI").replace(/[^\w-]/g, "_"),
	};
	const text = String(value);
	const whole = /^\$\{\{(.*)\}\}$/s.exec(text);
	if (whole && !whole[1].includes("${{")) return evaluateExpression(whole[1], context);
	return text.replace(/\$\{\{(.*?)\}\}/gs, (_, expression) => String(evaluateExpression(expression, context)));
}

const mainPush = (sha) => ({ event: "push", ref: "refs/heads/main", sha });
const PR_WORKFLOW = "CI (pull request)";
const pullRequest = (sha, workflow = PR_WORKFLOW) => ({ event: "pull_request", ref: "refs/pull/7/merge", sha, workflow, pr: "7" });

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

	it("runs on a pull request only when ci-pr.yml calls it, which keeps the required check name (senpi#7969)", () => {
		assert.deepEqual(Object.keys(workflow.on).sort(), ["push", "schedule", "workflow_call", "workflow_dispatch"]);
	});

	it("keeps one group per pull request, so a newer push or restack still cancels the superseded run", () => {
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

	// senpi#8047: a branch diagnostic dispatch and the checkpoint replaced each other's queued run.
	it("gives a dispatch on another branch its own group, apart from the checkpoint and that branch's pushes", () => {
		const { group } = workflow.concurrency;
		const branchDispatch = { event: "workflow_dispatch", ref: "refs/heads/fix/x", sha: "b1" };
		const checkpoint = { event: "schedule", ref: "refs/heads/main", sha: "c1" };
		assert.notEqual(evaluate(group, branchDispatch), evaluate(group, checkpoint));
		assert.notEqual(evaluate(group, branchDispatch), evaluate(group, { event: "workflow_dispatch", ref: "refs/heads/fix/y", sha: "b2" }));
		assert.notEqual(evaluate(group, branchDispatch), evaluate(group, { event: "push", ref: "refs/heads/fix/x", sha: "b1" }));
	});

	it("never shares a group between a pull request run and a main push run", () => {
		const { group } = workflow.concurrency;
		assert.notEqual(evaluate(group, pullRequest("c1")), evaluate(group, mainPush("c1")));
	});

	// senpi#8348: only a pull request run is cancelled; a newer dispatch on a branch shares the older one's group, so it
	// replaces it only while it waits in the queue.
	it("never cancels a started dispatch, on a branch or on main", () => {
		const { group, "cancel-in-progress": cancel } = workflow.concurrency;
		const branchDispatch = (sha) => ({ event: "workflow_dispatch", ref: "refs/heads/fix/x", sha });
		assert.equal(evaluate(group, branchDispatch("b1")), evaluate(group, branchDispatch("b2")));
		assert.equal(evaluate(cancel, branchDispatch("b1")), false);
		assert.equal(evaluate(cancel, { event: "workflow_dispatch", ref: "refs/heads/main", sha: "c1" }), false);
		assert.equal(evaluate(cancel, { event: "schedule", ref: "refs/heads/main", sha: "c1" }), false);
	});
});

// senpi#8348: every other pull-request-triggered workflow cancels its superseded PR run and never a main run.
describe("pull request concurrency of the other workflows", () => {
	const files = ["registry-packages-published.yml", "model-catalog-refresh.yml", "opengateway-catalog-refresh.yml"];
	const pr = (sha) => ({ event: "pull_request", ref: "refs/pull/7/merge", sha, pr: "7" });

	it("cancels a superseded pull request run", () => {
		for (const file of files) {
			const { group, "cancel-in-progress": cancel } = readWorkflow(file).concurrency;
			assert.equal(evaluate(group, pr("a")), evaluate(group, pr("b")), file);
			assert.equal(evaluate(cancel, pr("a")), true, file);
		}
	});

	it("never cancels a main push, schedule or dispatch run", () => {
		for (const file of files) {
			const { "cancel-in-progress": cancel } = readWorkflow(file).concurrency;
			for (const event of ["push", "schedule", "workflow_dispatch"])
				assert.equal(evaluate(cancel, { event, ref: "refs/heads/main", sha: "c1" }), false, `${file} ${event}`);
		}
	});

	it("gives each main push of the registry check its own group, so a newer push never replaces a queued one", () => {
		const { group } = readWorkflow("registry-packages-published.yml").concurrency;
		assert.notEqual(evaluate(group, mainPush("c1")), evaluate(group, mainPush("c2")));
	});
});
