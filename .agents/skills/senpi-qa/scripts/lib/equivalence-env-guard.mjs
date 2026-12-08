// The fused-equivalence harness compares its CLI children's observations against goldens recorded in a clean
// environment, so nothing the harness inherits may steer those children. An agent shell (omo, senpi, pi) exports
// OMO_*, SENPI_* and PI_* variables (agent dirs, brand, runtime, session and timing knobs); passed through, they
// changed the children's event order and produced ~640 false O6 diffs on an unchanged tree. The harness removes
// them from its own environment before any child starts; the variables it needs, it sets on the child itself.

const AGENT_ENV = /^(OMO|SENPI|PI)_/;

/** CI plumbing with an agent prefix that never reaches a child's behavior (scripts/test-temp-guard.mjs). */
const HARNESS_ENV = new Set(["SENPI_TEST_TEMP_GUARD", "SENPI_TEST_TEMP_REGISTRY"]);

/** Sorted names of the inherited agent variables in `env`. */
export function inheritedAgentEnv(env) {
	return Object.keys(env)
		.filter((name) => AGENT_ENV.test(name) && !HARNESS_ENV.has(name))
		.sort();
}

/**
 * Deletes every inherited agent variable from `env` (the harness's own `process.env` by default) and writes one
 * `eq-env-guard scrubbed=<names>` line to stderr when it removed any. Names only: values can hold paths or tokens.
 */
export function scrubInheritedAgentEnv(env = process.env, stderr = process.stderr) {
	const names = inheritedAgentEnv(env);
	for (const name of names) delete env[name];
	if (names.length) stderr.write(`eq-env-guard scrubbed=${names.join(",")}\n`);
	return names;
}
