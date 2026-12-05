import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findAgentsMdUp } from "../../../src/core/extensions/builtin/nested-agents-md/core/find-agents-md-up.ts";
import { discoverTtsrRulesSync } from "../../../src/core/extensions/builtin/ttsr/discovery.ts";
import { defaultInstructionScope, resolveInstructionScope } from "../../../src/core/instruction-scope.ts";

// omo#15455: the two other loaders that read instruction text from disk honour the same scope as the context
// files and the rules builtin: TTSR stream rules (whose global directory sits in the home directory) and the
// nested AGENTS.md directory context injected on reads. Guards the config contract on each loader's public
// entry point.
const roots: string[] = [];

function root(): string {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "senpi-omo15455-walks-")));
	roots.push(dir);
	return dir;
}

function write(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

const TTSR_RULE = (name: string) => `---\ncondition: "${name}"\n---\n\nremediation ${name}\n`;

describe("omo#15455: TTSR and nested AGENTS.md under the instruction scope", () => {
	afterEach(() => {
		while (roots.length > 0) rmSync(roots.pop() ?? "", { recursive: true, force: true });
	});

	it("drops the global ~/.senpi/ttsr rules with agentDirOnly and keeps the project's", () => {
		const home = join(root(), "home");
		const project = join(home, "workspace");
		write(join(home, ".senpi", "ttsr", "home-rule.md"), TTSR_RULE("home-rule"));
		write(join(project, ".senpi", "ttsr", "project-rule.md"), TTSR_RULE("project-rule"));
		const names = (agentDirOnly: boolean) =>
			discoverTtsrRulesSync(
				project,
				home,
				resolveInstructionScope({ settings: { agentDirOnly }, agentDir: home, env: {}, homeDir: home }),
			)
				.rules.map((rule) => rule.name)
				.sort();

		expect(names(false)).toEqual(["home-rule", "project-rule"]);
		expect(names(true)).toEqual(["project-rule"]);
	});

	it("stops the TTSR project-root walk at stopAt, inclusive", () => {
		const home = join(root(), "home");
		const workspace = join(home, "workspace");
		const inner = join(workspace, "inner");
		mkdirSync(inner, { recursive: true });
		write(join(workspace, ".senpi", "ttsr", "workspace-rule.md"), TTSR_RULE("workspace-rule"));
		const names = (stopAt: string) =>
			discoverTtsrRulesSync(
				inner,
				home,
				resolveInstructionScope({ settings: { stopAt }, agentDir: home, env: {}, homeDir: home }),
			).rules.map((rule) => rule.name);

		expect(names(workspace)).toEqual(["workspace-rule"]);
		expect(names(inner)).toEqual([]);
	});

	it("never injects the home directory's AGENTS.md as directory context with agentDirOnly", async () => {
		const base = root();
		const home = join(base, "home");
		const sub = join(home, "notes");
		write(join(home, "AGENTS.md"), "home");
		write(join(sub, "AGENTS.md"), "notes");
		const found = (agentDirOnly: boolean) =>
			findAgentsMdUp({
				startDir: sub,
				rootDir: base,
				scope: agentDirOnly
					? resolveInstructionScope({ settings: { agentDirOnly }, agentDir: home, env: {}, homeDir: home })
					: defaultInstructionScope(home),
			});

		expect(await found(false)).toEqual([join(home, "AGENTS.md"), join(sub, "AGENTS.md")]);
		expect(await found(true)).toEqual([join(sub, "AGENTS.md")]);
	});

	it("reads stopAt inclusively for directory context", async () => {
		const base = root();
		const outer = join(base, "outer");
		const mid = join(outer, "mid");
		const leaf = join(mid, "leaf");
		for (const dir of [outer, mid, leaf]) write(join(dir, "AGENTS.md"), dir);
		const scope = resolveInstructionScope({ settings: { stopAt: mid }, agentDir: base, env: {}, homeDir: base });

		expect(await findAgentsMdUp({ startDir: leaf, rootDir: base, scope })).toEqual([
			join(mid, "AGENTS.md"),
			join(leaf, "AGENTS.md"),
		]);
	});
});
