#!/usr/bin/env node
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stopStepTree } from "./release-forced-test-tree.mjs";

describe("release-forced-test-tree stop walk (senpi#6141)", () => {
	it("stops the group a detached child moves into after a pass listed it in its parent's group", () => {
		// Pass 1 lists pid 20 between fork and setsid, still in the step's group 10; from pass 2 on it leads group 20.
		const passes = [
			[{ pid: 20, pgid: 10 }],
			[{ pid: 20, pgid: 20 }],
		];
		let pass = 0;
		const stopped = [];
		const { groups } = stopStepTree(
			10,
			() => passes[Math.min(pass++, passes.length - 1)],
			(pgid) => stopped.push(pgid),
		);
		assert.deepEqual(stopped, [10, 20]);
		assert.deepEqual([...groups], [10, 20]);
	});

	it("walks every detached group down the tree once", () => {
		const table = [
			{ pid: 20, pgid: 20 },
			{ pid: 30, pgid: 30 },
			{ pid: 31, pgid: 30 },
		];
		const stopped = [];
		const { pids } = stopStepTree(
			10,
			() => table,
			(pgid) => stopped.push(pgid),
		);
		assert.deepEqual(stopped, [10, 20, 30]);
		assert.deepEqual([...pids], [10, 20, 30, 31]);
	});
});
