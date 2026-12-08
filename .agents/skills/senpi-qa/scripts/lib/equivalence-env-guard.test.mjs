import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inheritedAgentEnv, scrubInheritedAgentEnv } from "./equivalence-env-guard.mjs";

const harness = join(dirname(fileURLToPath(import.meta.url)), "..", "scenarios", "fused-equivalence-qa.mjs");

test("scrubs every OMO_, SENPI_ and PI_ variable and keeps CI temp plumbing and unrelated names", () => {
	const env = {
		OMO_CODING_AGENT_DIR: "/a",
		SENPI_BRAND: "{}",
		PI_SESSION_ID: "s",
		SENPI_TEST_TEMP_GUARD: "1",
		SENPI_TEST_TEMP_REGISTRY: "/r",
		PATH: "/bin",
		EQ_GONDOLIN_IMAGE_STORE: "/g",
		OMOX: "not a prefix match",
	};
	const written = [];
	const names = scrubInheritedAgentEnv(env, { write: (line) => written.push(line) });
	assert.deepEqual(names, ["OMO_CODING_AGENT_DIR", "PI_SESSION_ID", "SENPI_BRAND"]);
	assert.deepEqual(Object.keys(env).sort(), [
		"EQ_GONDOLIN_IMAGE_STORE",
		"OMOX",
		"PATH",
		"SENPI_TEST_TEMP_GUARD",
		"SENPI_TEST_TEMP_REGISTRY",
	]);
	assert.deepEqual(written, ["eq-env-guard scrubbed=OMO_CODING_AGENT_DIR,PI_SESSION_ID,SENPI_BRAND\n"]);
	assert.deepEqual(inheritedAgentEnv(env), []);
});

test("a clean environment is left alone and reports nothing", () => {
	const env = { PATH: "/bin" };
	const written = [];
	assert.deepEqual(scrubInheritedAgentEnv(env, { write: (line) => written.push(line) }), []);
	assert.deepEqual(env, { PATH: "/bin" });
	assert.deepEqual(written, []);
});

test("the EQ entry scrubs inherited agent variables before it reads its arguments", () => {
	const { PATH, HOME } = process.env;
	const run = spawnSync(process.execPath, [harness], {
		encoding: "utf8",
		timeout: 60_000,
		env: { PATH, HOME, OMO_NATIVE: "1", PI_CODING_AGENT_DIR: "/tmp/x", SENPI_TEST_TEMP_GUARD: "1" },
	});
	assert.equal(run.status, 2, run.stderr);
	const lines = run.stderr.split("\n");
	const guard = lines.findIndex((line) => line.startsWith("eq-env-guard scrubbed="));
	const refusal = lines.findIndex((line) => line.includes("pass --compare or --record"));
	assert.equal(lines[guard], "eq-env-guard scrubbed=OMO_NATIVE,PI_CODING_AGENT_DIR");
	assert.ok(refusal > guard, run.stderr);
});
