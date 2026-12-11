#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

const AGENT_DIR_ENV_SUFFIX = "_CODING_AGENT_DIR";

/**
 * Points a test run, and every process it spawns, at `<root>/agent` (senpi#3867).
 *
 * Drops every inherited `*_CODING_AGENT_DIR` lane (the omo launcher exports `OMO_` and `SENPI_`
 * lanes that name the user's real agent dir) and sets `SENPI_CODING_AGENT_DIR`. Children inherit
 * the quarantined dir, so a kernel or compiled binary a test starts never resolves the real one.
 * `SENPI_TEST_AGENT_DIR_GUARD=1` arms `getAgentDir()`'s refusal of the real dir in this tree only, and
 * `SENPI_TEST_AGENT_DIR_GUARD_HOME` tells that guard the real account home (senpi#8527).
 * `SENPI_TEST_USE_REAL_AGENT_DIR=1` keeps the inherited env untouched.
 */
export function quarantineAgentDirEnv(env, root) {
	if (env.SENPI_TEST_USE_REAL_AGENT_DIR === "1") return env;
	const next = { ...env };
	for (const key of Object.keys(next)) if (key.endsWith(AGENT_DIR_ENV_SUFFIX)) delete next[key];
	const agentDir = join(root, "agent");
	// A host started on this agent dir refuses it as a key root if group or others can write it (senpi#4541).
	mkdirSync(agentDir, { recursive: true, mode: 0o700 });
	next.SENPI_CODING_AGENT_DIR = agentDir;
	next.SENPI_TEST_AGENT_DIR_GUARD = "1";
	next.SENPI_TEST_AGENT_DIR_GUARD_HOME = realAccountHome(env);
	return next;
}

/**
 * The real account home, whatever `$HOME` says (senpi#8527). Node reads the account database. Bun answers `$HOME`
 * for the same call and reads the database only when it starts without one, so under Bun a child started without
 * `HOME` and `USERPROFILE` is asked. A probe that fails leaves this process's own answer.
 */
export function realAccountHome(env = process.env) {
	if (process.versions.bun !== undefined) {
		const withoutHome = { ...env };
		delete withoutHome.HOME;
		delete withoutHome.USERPROFILE;
		const probe = spawnSync(process.execPath, ["-e", "process.stdout.write(require('node:os').homedir())"], {
			env: withoutHome,
			encoding: "utf8",
			timeout: 10_000,
		});
		if (probe.status === 0 && probe.stdout !== "") return probe.stdout;
	}
	try {
		return userInfo().homedir || homedir();
	} catch {
		// No account entry for this uid (a container user): the guard's own lookup falls back the same way.
		return homedir();
	}
}
