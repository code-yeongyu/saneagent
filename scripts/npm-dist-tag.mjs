#!/usr/bin/env node
// Points one npm dist-tag of every published senpi package at an already published version, then reads it back
// (.github/workflows/npm-dist-tag.yml). Moving `latest` is the rollback for a broken release: it needs confirm ==
// version, a reason, a dispatch on main and an admin or maintain role for the actor and the triggering actor.
// Nothing moves until every package is confirmed published at the target, and every refusal names what to change.
//
// Inputs (environment): VERSION, DIST_TAG, CONFIRM, REASON, INCIDENT, DEPRECATE_PREVIOUS, DRY_RUN, ACTOR,
// TRIGGERING_ACTOR, REPOSITORY, REF, NODE_AUTH_TOKEN (writes only), READBACK_DELAYS (seconds, default "0 10 20 30 60").

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

import { registryPackageNames } from "./registry-packages.mjs";

const CALVER_RE = /^\d{4}\.\d{1,2}\.\d{1,2}(?:-\d+)?$/;
const LOGIN_RE = /^[A-Za-z0-9-]+$/;

class Refusal extends Error {
	constructor(message, next = "Fix the input named above and dispatch again; nothing was moved.") {
		super(message);
		this.next = next;
	}
}

function tool(command, args) {
	try {
		return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	} catch {
		return null;
	}
}

const npmView = (spec, field) => tool("npm", ["view", spec, field, "--prefer-online"]) ?? "";

function admit(input) {
	if (!CALVER_RE.test(input.version)) {
		throw new Refusal(`version must be a published senpi CalVer such as 2026.11.29 or 2026.11.29-4, got '${input.version}'.`);
	}
	if (!/^[a-z][a-z0-9-]*$/.test(input.distTag)) {
		throw new Refusal(`dist_tag must be a lowercase npm tag such as latest, got '${input.distTag}'.`);
	}
	if (input.distTag !== "latest") return;
	if (input.confirm !== input.version) {
		throw new Refusal(`moving latest needs confirm=${input.version} (repeat the version exactly); got confirm='${input.confirm}'.`);
	}
	if (input.reason.trim() === "") {
		throw new Refusal("moving latest needs a reason (what is broken in the current latest, or the owner's order).");
	}
	if (input.ref !== "refs/heads/main") {
		throw new Refusal(`moving latest runs only from the workflow on main; this run is on '${input.ref}'. Dispatch it with --ref main.`);
	}
	for (const login of new Set([input.actor, input.triggeringActor])) {
		if (!LOGIN_RE.test(login)) throw new Refusal(`actor '${login}' is not a GitHub user login, so its repository role cannot be checked.`);
		const role = tool("gh", ["api", `repos/${input.repository}/collaborators/${login}/permission`, "--jq", ".role_name"]);
		if (role === null) {
			throw new Refusal(`could not read the repository role of ${login}.`, "Re-run the job; if it keeps failing, check the GitHub API status.");
		}
		if (role !== "admin" && role !== "maintain") {
			throw new Refusal(`${login} has repository role '${role}'; only admin or maintain may move latest.`, "Ask a repository admin or maintainer to dispatch it.");
		}
	}
}

/** Rows in publish order: the libraries before @code-yeongyu/senpi, which pins them exactly. */
function plan(input) {
	const rows = [...registryPackageNames.values()].map((name) => {
		const before = npmView(name, `dist-tags.${input.distTag}`) || "none";
		return { name, before, state: before === input.version ? "unchanged" : "planned" };
	});
	const missing = rows.filter((row) => npmView(`${row.name}@${input.version}`, "version") !== input.version).map((row) => `${row.name}@${input.version}`);
	if (missing.length > 0) {
		throw new Refusal(
			`not published at the target version: ${missing.join(", ")}.`,
			"Pick a version every package published: npm view @code-yeongyu/senpi versions --json.",
		);
	}
	return rows;
}

function deprecationTargets(input, rows) {
	if (input.distTag !== "latest" || !input.deprecatePrevious) return [];
	const previous = new Set(rows.map((row) => row.before).filter((before) => before !== "none" && before !== input.version));
	return [...previous].flatMap((version) => rows.map((row) => `${row.name}@${version}`));
}

async function readBack(rows, version, distTag, delays) {
	let pending = rows;
	for (const delay of delays) {
		if (pending.length === 0) break;
		await new Promise((resolve) => setTimeout(resolve, delay * 1000));
		pending = pending.filter((row) => {
			if (npmView(row.name, `dist-tags.${distTag}`) !== version) return true;
			if (row.state === "moved") row.state = "ok";
			return false;
		});
	}
	if (pending.length > 0) {
		const shown = pending.map((row) => `${row.name} ${distTag}=${npmView(row.name, `dist-tags.${distTag}`) || "none"} (want ${version})`);
		throw new Refusal(
			`the registry does not read back the move for: ${shown.join(", ")}.`,
			"Wait a few minutes and run: npm view <package> dist-tags --json. If it still differs, dispatch the same inputs again.",
		);
	}
}

function summary(input, result) {
	const lines = [
		`## npm dist-tag move: \`${input.distTag}\` -> \`${input.version}\``,
		"",
		"| Field | Value |",
		"| --- | --- |",
		`| Result | \`${result.status}\` |`,
		`| Dry run | \`${input.dryRun}\` |`,
		`| Actor | \`${input.actor || "unknown"}\` (triggered by \`${input.triggeringActor || "unknown"}\`) |`,
		`| Reason | ${input.reason || "none given"} |`,
		`| Incident | ${input.incident || "none given"} |`,
	];
	if (result.failure) lines.push(`| Failure | ${result.failure.replaceAll("|", "\\|")} |`);
	if (result.rows.length > 0) {
		lines.push("", "| Package | Before | Target | State |", "| --- | --- | --- | --- |");
		for (const row of result.rows) lines.push(`| \`${row.name}\` | \`${row.before}\` | \`${input.version}\` | ${row.state} |`);
	}
	if (result.deprecated.length > 0) lines.push("", `Deprecated: ${result.deprecated.map((spec) => `\`${spec}\``).join(", ")}`);
	if (result.next) lines.push("", `**Next:** ${result.next}`);
	return `${lines.join("\n")}\n`;
}

export async function moveDistTag(env) {
	const input = {
		version: env.VERSION ?? "",
		distTag: env.DIST_TAG ?? "",
		confirm: env.CONFIRM ?? "",
		reason: env.REASON ?? "",
		incident: env.INCIDENT ?? "",
		deprecatePrevious: env.DEPRECATE_PREVIOUS === "true",
		dryRun: env.DRY_RUN === "true",
		actor: env.ACTOR ?? "",
		triggeringActor: env.TRIGGERING_ACTOR ?? "",
		repository: env.REPOSITORY ?? "code-yeongyu/senpi",
		ref: env.REF ?? "",
		token: env.NODE_AUTH_TOKEN ?? "",
		delays: (env.READBACK_DELAYS ?? "0 10 20 30 60").split(/\s+/).filter(Boolean).map(Number),
	};
	const result = { status: "success", phase: "validate", rows: [], deprecated: [], failure: "", next: "" };
	try {
		admit(input);
		result.phase = "plan";
		result.rows = plan(input);
		const deprecations = deprecationTargets(input, result.rows);
		for (const row of result.rows) console.log(`plan: ${row.name} ${input.distTag}: ${row.before} -> ${input.version} (${row.state})`);
		for (const spec of deprecations) console.log(`plan: deprecate ${spec}`);
		if (input.dryRun) {
			result.next = "Dry run: nothing moved. Dispatch again with dry_run=false to apply this plan.";
			return result;
		}
		result.phase = "move";
		if (input.token === "") {
			throw new Refusal(
				"the NPM_TOKEN repository secret is empty, so no dist-tag can be written.",
				"Add an npm granular access token with read and write on every @code-yeongyu/senpi* package as the NPM_TOKEN repository secret (Settings > Secrets and variables > Actions), then dispatch again.",
			);
		}
		for (const row of result.rows.filter((candidate) => candidate.state === "planned")) {
			if (tool("npm", ["dist-tag", "add", `${row.name}@${input.version}`, input.distTag]) === null) {
				throw new Refusal(
					`npm dist-tag add ${row.name}@${input.version} ${input.distTag} failed; the rows marked moved above it already point at ${input.version}.`,
					"Dispatch the same inputs again: every move is idempotent and rows already at the target are left alone.",
				);
			}
			row.state = "moved";
		}
		result.phase = "read-back";
		await readBack(result.rows, input.version, input.distTag, input.delays);
		result.phase = "deprecate";
		const message = `Rolled back from ${input.distTag}: ${input.reason.trim()}. Install ${input.version} or later.`;
		for (const spec of deprecations) {
			if (tool("npm", ["deprecate", spec, message]) === null) {
				throw new Refusal(`npm deprecate ${spec} failed; ${input.distTag} already points at ${input.version}.`, "Dispatch again with the same inputs to finish the deprecations.");
			}
			result.deprecated.push(spec);
		}
		result.next = `npm now serves ${input.version} on ${input.distTag}. Installs and updates stop taking the old version, but copies that already updated keep it: ship a fixed release next. To undo, dispatch again with the version in the Before column.`;
		return result;
	} catch (error) {
		if (!(error instanceof Refusal)) throw error;
		result.status = `failed in ${result.phase}`;
		result.failure = error.message;
		result.next = error.next;
		console.log(`::error::${error.message}`);
		console.log(`Next: ${error.next}`);
		return result;
	} finally {
		if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary(input, result));
	}
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const result = await moveDistTag(process.env);
	process.exitCode = result.status === "success" ? 0 : 1;
}
