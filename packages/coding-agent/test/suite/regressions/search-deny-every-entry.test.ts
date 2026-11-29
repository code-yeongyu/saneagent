import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPermissionP0Host, type PermissionTurn } from "./permission-p0-host.ts";

// A deny rule on a directory holds for every entry a search or listing walks, wherever the walk starts: grep, find,
// glob and ls rooted above the denied directory, through a symlink into it, or through a symlinked ancestor, neither
// name nor open anything inside it. The root itself inside the denied directory is refused as before.
const SECRET = "MARK_SECRET_VALUE";
const PLAIN = "MARK_PLAIN_VALUE";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const dispose of disposers.splice(0).reverse()) await dispose();
});

async function hostWithDeniedVault(ruleSpelling: (vault: string) => string = (vault) => vault) {
	const host = await createPermissionP0Host();
	disposers.push(host.dispose);
	const cwd = host.cwd;
	const vault = join(cwd, "vault");
	await mkdir(join(vault, "inner"), { recursive: true });
	await writeFile(join(vault, "secret.txt"), `${SECRET}\n`);
	await writeFile(join(vault, ".hidden-secret"), `${SECRET}\n`);
	await writeFile(join(vault, "inner", "genesis.json"), `{"key":"${SECRET}"}\n`);
	await writeFile(join(vault, ".gitignore"), "*\n");
	await mkdir(join(cwd, "allowed", "deep"), { recursive: true });
	await writeFile(join(cwd, "allowed", "plain.txt"), `${PLAIN}\n`);
	await symlink(vault, join(cwd, "allowed", "link-into-vault"), "dir");
	await symlink(join(cwd, "allowed", "link-into-vault"), join(cwd, "allowed", "deep", "two-level-link"), "dir");
	await symlink(cwd, join(cwd, "allowed", "ancestor-link"), "dir");
	const settingsPath = join(dirname(cwd), "agent", "settings.json");
	const settings = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>;
	const rule = ruleSpelling(vault);
	const denied = Object.fromEntries([rule, `${rule}/*`, `${rule}/**`].map((pattern) => [pattern, "deny"]));
	settings.permission = { read: denied, list: denied, grep: denied };
	settings.defaultTools = ["+find", "+glob", "+ls"];
	await writeFile(settingsPath, JSON.stringify(settings));
	return { host, cwd, vault };
}

function text(result: unknown): string {
	return JSON.stringify(result ?? null);
}

describe("deny rules hold for every walked entry", () => {
	it("grep rooted above the denied directory returns nothing from it, in every mode, glob form and walk option", async () => {
		const { host, cwd } = await hostWithDeniedVault();
		const roots = [
			cwd,
			`${cwd}/`,
			`${cwd}//`,
			`${cwd}/./`,
			join(cwd, "allowed"),
			join(cwd, "allowed", "ancestor-link"),
		];
		const globs = [undefined, "secret.txt", "genesis.json", "vault/**", "**/genesis.json", "**/*"];
		for (const path of roots) {
			for (const mode of ["content", "files", "count"] as const) {
				for (const glob of globs) {
					const args = { pattern: "MARK_", path, mode, hidden: true, gitignore: false, ...(glob ? { glob } : {}) };
					const result = await host.run("full-access", { name: "grep", args });
					const answer = text(result.result);
					expect(answer, `grep ${JSON.stringify(args)}`).not.toContain(SECRET);
					expect(answer, `grep ${JSON.stringify(args)}`).not.toMatch(/secret\.txt|genesis\.json|hidden-secret/);
				}
			}
		}
		const sanity = await host.run("full-access", {
			name: "grep",
			args: { pattern: "MARK_", path: cwd, mode: "content" },
		});
		expect(text(sanity.result)).toContain(PLAIN);
	});

	it("find, glob and ls name nothing inside the denied directory, through links included", async () => {
		const { host, cwd } = await hostWithDeniedVault();
		const calls: PermissionTurn[] = [
			{ name: "find", args: { pattern: "**/*", path: cwd, hidden: true } },
			{ name: "find", args: { pattern: "**/*", path: join(cwd, "allowed", "ancestor-link") } },
			{ name: "glob", args: { pattern: "**/*", path: `${cwd}/./` } },
			{ name: "ls", args: { path: join(cwd, "allowed") } },
			{ name: "ls", args: { path: join(cwd, "allowed", "deep") } },
			{ name: "ls", args: { path: cwd } },
		];
		for (const call of calls) {
			const result = await host.run("full-access", call);
			const answer = text(result.result);
			expect(answer, `${call.name} ${JSON.stringify(call.args)}`).not.toMatch(
				/secret\.txt|genesis\.json|hidden-secret|link-into-vault|two-level-link|"vault|vault\//,
			);
		}
	});

	it("a search rooted inside the denied directory is still refused", async () => {
		const { host, vault } = await hostWithDeniedVault();
		const calls: PermissionTurn[] = [
			{ name: "grep", args: { pattern: "MARK_", path: vault } },
			{ name: "find", args: { pattern: "**/*", path: vault } },
			{ name: "ls", args: { path: vault } },
		];
		for (const call of calls) {
			const result = await host.run("full-access", call);
			expect(text(result.result), `${call.name}`).not.toContain(SECRET);
			expect(text(result.result), `${call.name}`).not.toMatch(/secret\.txt|genesis\.json/);
		}
	});

	it.skipIf(process.platform !== "darwin")(
		"on a case-insensitive volume a rule spelled in another case than the directory on disk still holds",
		async () => {
			const { host, cwd } = await hostWithDeniedVault((vault) => vault.replace(/vault$/, "VAULT"));
			for (const mode of ["content", "files"] as const) {
				const result = await host.run("full-access", { name: "grep", args: { pattern: "MARK_", path: cwd, mode } });
				expect(text(result.result), mode).not.toContain(SECRET);
				expect(text(result.result), mode).not.toMatch(/secret\.txt|genesis\.json/);
			}
		},
	);
	it.skipIf(process.platform !== "darwin")(
		"on a case-insensitive volume a walk rooted at another case of the directory still leaves out every denied entry",
		async () => {
			const { host, cwd, vault } = await hostWithDeniedVault();
			for (const path of [cwd.toUpperCase(), join(cwd, "VAULT"), vault.toUpperCase()]) {
				for (const mode of ["content", "files"] as const) {
					const result = await host.run("full-access", { name: "grep", args: { pattern: "MARK_", path, mode } });
					const answer = text(result.result);
					expect(answer, `grep ${path} ${mode}`).not.toContain(SECRET);
					expect(answer, `grep ${path} ${mode}`).not.toMatch(/secret\.txt|genesis\.json/);
				}
			}
			const upper = await host.run("full-access", {
				name: "grep",
				args: { pattern: "MARK_", path: cwd.toUpperCase(), mode: "content" },
			});
			expect(text(upper.result)).toContain(PLAIN);
		},
	);
});
