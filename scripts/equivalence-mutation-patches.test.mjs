#!/usr/bin/env node
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { mutations } from "../.agents/skills/senpi-qa/scenarios/fused-equivalence/mutations/manifest.mjs";
import { patchApplies } from "../.agents/skills/senpi-qa/scripts/lib/equivalence-mutation-scratch.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const patchDir = join(repoRoot, ".agents/skills/senpi-qa/scenarios/fused-equivalence/mutations");

// Keep the shipped mutation payload executable on ordinary PRs too, before heavy EQ runs on main (#8560).
for (const mutation of mutations.filter((row) => row.patch)) {
	test(`shipped EQ mutation applies: ${mutation.patch}`, () => {
		assert.ok(patchApplies(repoRoot, join(patchDir, mutation.patch)), `${mutation.patch} does not apply`);
	});
}
