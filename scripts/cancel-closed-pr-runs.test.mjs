#!/usr/bin/env node

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runsToCancel } from "./cancel-closed-pr-runs.mjs";

const pr = { number: 7, headRef: "feat/x", headRepo: "code-yeongyu/senpi", selfRunId: 1 };
const run = (id, overrides = {}) => ({
	id,
	event: "pull_request",
	head_branch: "feat/x",
	head_repository: { full_name: "code-yeongyu/senpi" },
	pull_requests: [{ number: 7 }],
	...overrides,
});

describe("cancel a closed pull request's unfinished runs (senpi#7894)", () => {
	it("cancels only that pull request's own PR-event runs", () => {
		const runs = [
			run(10),
			run(11, { event: "pull_request_target", pull_requests: [] }),
			run(1),
			run(12, { event: "push" }),
			run(13, { head_branch: "feat/y" }),
			run(14, { head_repository: { full_name: "someone/fork" } }),
			run(15, { pull_requests: [{ number: 8 }] }),
		];
		assert.deepEqual(runsToCancel(runs, pr).map((r) => r.id), [10, 11]);
	});
});
