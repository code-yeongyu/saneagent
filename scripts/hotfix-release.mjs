#!/usr/bin/env node
/**
 * One command for the emergency hotfix route (senpi#7839, .senpi/skills/release.md "Hotfix"): ship the last published release plus
 * merged fix PRs. It checks what it can locally, dispatches publish-npm.yml on main with the hotfix inputs and prints the
 * run, so an agent never assembles the inputs by hand.
 *
 *   node scripts/hotfix-release.mjs --prs 7836[,7840] --reason "<why>" --incident <issue url> [--base v2026.11.30] [--dry-run]
 *
 * The workflow repeats every check (role, base, picks) before anything is built; these local ones only fail faster.
 */

import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { parseHotfixPrs } from "./release-hotfix.mjs";

const DEFAULT_REPO = "code-yeongyu/senpi";
const INCIDENT_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+$/;
const TAG_RE = /^v\d{4}\.\d{1,2}\.\d{1,2}(-\d+)?$/;

/**
 * The local refusals and the `gh workflow run` arguments for one hotfix.
 * @param {{prs?: string, reason?: string, incident?: string, base?: string, dryRun: boolean, repo: string,
 *   pullRequest: (number: number) => {state: string, baseRefName: string}, tagExists: (tag: string) => boolean}} input
 * @returns {{refusals: string[], args: string[]}}
 */
export function planHotfixDispatch(input) {
	const refusals = [];
	let numbers = [];
	try {
		numbers = parseHotfixPrs(input.prs);
	} catch (error) {
		refusals.push(error instanceof Error ? error.message : String(error));
	}
	for (const number of numbers) {
		const pr = input.pullRequest(number);
		if (pr.state !== "MERGED") refusals.push(`#${number} is ${pr.state.toLowerCase()}; merge it to main first`);
		else if (pr.baseRefName !== "main") refusals.push(`#${number} was merged into ${pr.baseRefName}, not main`);
	}
	if (!input.reason?.trim()) refusals.push('--reason is required: one line on why this cannot wait for a normal release');
	if (!INCIDENT_RE.test(input.incident ?? "")) refusals.push("--incident must be an issue URL like https://github.com/code-yeongyu/senpi/issues/123");
	if (input.base) {
		if (!TAG_RE.test(input.base)) refusals.push(`--base ${input.base} is not a release tag like v2026.11.30`);
		else if (!input.tagExists(input.base)) refusals.push(`--base ${input.base} does not exist on ${input.repo}`);
	}
	const args = ["workflow", "run", "publish-npm.yml", "--repo", input.repo, "--ref", "main"];
	args.push("-f", `hotfix_prs=${numbers.join(",")}`, "-f", `hotfix_reason=${input.reason ?? ""}`, "-f", `hotfix_incident=${input.incident ?? ""}`);
	if (input.base) args.push("-f", `hotfix_base=${input.base}`);
	if (input.dryRun) args.push("-f", "dry_run=true");
	return { refusals, args };
}

function main() {
	const { values } = parseArgs({
		options: {
			prs: { type: "string" },
			reason: { type: "string" },
			incident: { type: "string" },
			base: { type: "string" },
			repo: { type: "string", default: DEFAULT_REPO },
			"dry-run": { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
		},
	});
	if (values.help) {
		process.stdout.write(
			'Usage: node scripts/hotfix-release.mjs --prs <n>[,<n>] --reason "<why>" --incident <issue url> [--base <tag>] [--dry-run] [--repo owner/name]\n',
		);
		return;
	}
	const gh = (args) => execFileSync("gh", args, { encoding: "utf8" });
	const { refusals, args } = planHotfixDispatch({
		...values,
		dryRun: values["dry-run"],
		pullRequest: (number) => JSON.parse(gh(["pr", "view", String(number), "--repo", values.repo, "--json", "state,baseRefName"])),
		tagExists: (tag) => {
			try {
				gh(["api", `repos/${values.repo}/git/ref/tags/${tag}`]);
				return true;
			} catch {
				return false;
			}
		},
	});
	if (refusals.length > 0) {
		for (const refusal of refusals) process.stderr.write(`hotfix: ${refusal}\n`);
		throw new Error(`${refusals.length} problem(s); nothing was dispatched`);
	}
	const since = new Date(Date.now() - 5_000).toISOString();
	gh(args);
	const runs = JSON.parse(
		gh(["run", "list", "--repo", values.repo, "--workflow", "publish-npm.yml", "--event", "workflow_dispatch", "--limit", "10", "--json", "databaseId,url,createdAt,displayTitle"]),
	);
	// Newest first: the first hotfix run created since the dispatch is this one.
	const run = runs.find((entry) => entry.createdAt >= since && entry.displayTitle.includes("hotfix"));
	process.stdout.write(
		run
			? `dispatched: ${run.url}\nwatch: gh run watch ${run.databaseId} --repo ${values.repo}\n`
			: `dispatched; find the run with: gh run list --repo ${values.repo} --workflow publish-npm.yml --limit 3\n`,
	);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	try {
		main();
	} catch (error) {
		process.stderr.write(`hotfix: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}
