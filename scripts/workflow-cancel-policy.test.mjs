#!/usr/bin/env node

// senpi#8348: `cancel-in-progress` may cancel only a pull request run. A push to main or a hotfix branch, a tag build, a
// release or publish, a schedule, a dispatch, a workflow_run (auto-revert) or a workflow_call from any of those is never
// cancelled. Checked for every concurrency block, workflow-level and job-level, of every workflow file.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";

const workflowDir = new URL("../.github/workflows/", import.meta.url);
const files = readdirSync(workflowDir).filter((file) => /\.ya?ml$/.test(file)).sort();
const PULL_REQUEST_ONLY = "${{ github.event_name == 'pull_request' }}";

const triggers = (on) => (typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {}));

/** Every concurrency block of a workflow with where it sits. A bare string is a group that never cancels. */
function concurrencyBlocks(workflow) {
	const blocks = [["workflow", workflow.concurrency]];
	for (const [name, job] of Object.entries(workflow.jobs ?? {})) blocks.push([`job ${name}`, job.concurrency]);
	return blocks.filter(([, block]) => block !== undefined && typeof block !== "string");
}

/**
 * The verdict for one `cancel-in-progress` value: `false`/absent never cancels; the pull-request-only expression
 * cancels only a pull request run; `true` is allowed only in a workflow that a pull request alone can start.
 * Anything else (another expression) is refused, so a new form has to be reviewed against this rule first.
 */
export function cancelVerdict(cancel, events) {
	if (cancel === undefined || cancel === false || cancel === "false") return "never";
	if (cancel === PULL_REQUEST_ONLY) return "pull_request";
	if ((cancel === true || cancel === "true") && events.length > 0 && events.every((event) => event === "pull_request")) {
		return "pull_request";
	}
	return `refused: ${JSON.stringify(cancel)} with triggers ${events.join(", ")}`;
}

describe("cancel-in-progress policy (senpi#8348)", () => {
	it("knows the allowed forms", () => {
		assert.equal(cancelVerdict(false, ["push"]), "never");
		assert.equal(cancelVerdict(undefined, ["push"]), "never");
		assert.equal(cancelVerdict(PULL_REQUEST_ONLY, ["push", "pull_request"]), "pull_request");
		assert.equal(cancelVerdict(true, ["pull_request"]), "pull_request");
		assert.match(cancelVerdict(true, ["pull_request", "push"]), /^refused/);
		assert.match(cancelVerdict(true, ["schedule"]), /^refused/);
		assert.match(cancelVerdict("${{ github.event_name != 'push' }}", ["push"]), /^refused/);
		assert.match(cancelVerdict("${{ github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch' }}", ["workflow_dispatch"]), /^refused/);
	});

	for (const file of files) {
		it(`${file} cancels only pull request runs`, () => {
			const workflow = parse(readFileSync(new URL(file, workflowDir), "utf8"));
			const events = triggers(workflow.on);
			for (const [where, block] of concurrencyBlocks(workflow)) {
				const verdict = cancelVerdict(block["cancel-in-progress"], events);
				assert.doesNotMatch(verdict, /^refused/, `${file} ${where}: ${verdict}`);
			}
		});
	}
});
