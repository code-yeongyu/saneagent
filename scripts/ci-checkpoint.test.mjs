#!/usr/bin/env node

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { decideCheckpoint } from "./ci-checkpoint.mjs";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const run = (id, event, status, conclusion = null) => ({ id, event, status, conclusion });

// senpi#8348: the checkpoint re-ran the full CI set on a main head that already had a run, 48 of 49 times a day.
describe("CI checkpoint decision", () => {
	it("dispatches when the main head has no CI run", () => {
		assert.equal(decideCheckpoint(SHA, []).dispatch, true);
	});

	// senpi#7914: a newer push replaced the head's own run before it started.
	it("dispatches when every CI run of the head was superseded", () => {
		for (const conclusion of ["cancelled", "skipped", "stale"]) {
			assert.equal(decideCheckpoint(SHA, [run(1, "push", "completed", conclusion)]).dispatch, true, conclusion);
		}
	});

	it("skips when a run of the head is queued, running or finished green or red", () => {
		for (const covering of [run(2, "push", "queued"), run(2, "push", "in_progress"), run(2, "workflow_dispatch", "waiting"),
			run(2, "push", "completed", "success"), run(2, "push", "completed", "failure"), run(2, "workflow_dispatch", "completed", "timed_out")]) {
			const decision = decideCheckpoint(SHA, [run(1, "push", "completed", "cancelled"), covering]);
			assert.equal(decision.dispatch, false, JSON.stringify(covering));
			assert.match(decision.reason, /run 2 /);
		}
	});

	// senpi#7914 via senpi#8355 review: a push run still `pending` waits for ci.yml's main group, so the next main push
	// replaces it before any job starts. It is no coverage; a protected checkpoint run waiting the same way is.
	it("dispatches when the head's only run is a push still waiting for its concurrency group", () => {
		assert.equal(decideCheckpoint(SHA, [run(1, "push", "pending")]).dispatch, true);
		for (const event of ["schedule", "workflow_dispatch"]) {
			assert.equal(decideCheckpoint(SHA, [run(1, "push", "pending"), run(2, event, "pending")]).dispatch, false, event);
		}
	});

	it("dispatches on every tick while each new main head's pending push replaces its predecessor's before it starts", () => {
		const heads = ["1", "2", "3"].map((digit) => digit.repeat(40));
		let dispatches = 0;
		for (const [tick, head] of heads.entries()) {
			// At tick N the head's push is pending; the previous head's push was cancelled before starting.
			if (decideCheckpoint(head, [run(tick + 1, "push", "pending")]).dispatch) dispatches += 1;
			if (tick > 0) assert.equal(decideCheckpoint(heads[tick - 1], [run(tick, "push", "completed", "cancelled")]).dispatch, true);
		}
		assert.equal(dispatches, heads.length);
	});
});

describe("ci-checkpoint.yml", () => {
	const workflow = parse(readFileSync(new URL("../.github/workflows/ci-checkpoint.yml", import.meta.url), "utf8"));

	it("runs the decision every 30 minutes with the permission to dispatch ci.yml and nothing more", () => {
		assert.deepEqual(workflow.on.schedule, [{ cron: "*/30 * * * *" }]);
		const job = workflow.jobs.checkpoint;
		assert.deepEqual(job.permissions, { contents: "read", actions: "write" });
		assert.ok(job.steps.some((step) => step.run === "node scripts/ci-checkpoint.mjs"));
		assert.equal(workflow.concurrency["cancel-in-progress"], false);
	});
});
