import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import minimalFooterExtension, { formatFooterTokens } from "../../src/core/extensions/builtin/minimal-footer.ts";

type FooterComponent = { render(width: number): string[]; dispose?(): void };
type FooterFactory = (tui: unknown, theme: unknown, footerData: unknown) => FooterComponent;
type Command = { handler(args: string, ctx: unknown): Promise<void> };

const dirs: string[] = [];

function createHarness(options: { provider: string; oauth: boolean }) {
	const agentDir = mkdtempSync(join(tmpdir(), "minimal-footer-"));
	dirs.push(agentDir);
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, Command>();
	const notifications: string[] = [];
	let footer: FooterFactory | undefined;

	const ctx = {
		hasUI: true,
		cwd: "/work/reading-app",
		agentDir,
		model: { provider: options.provider, id: "claude-opus-5-5" },
		modelRegistry: { isUsingOAuth: () => options.oauth },
		getContextUsage: () => ({ tokens: 75_000, contextWindow: 1_000_000, percent: 7.5 }),
		ui: {
			setFooter: (factory: FooterFactory | undefined) => {
				footer = factory;
			},
			notify: (message: string) => notifications.push(message),
		},
	};

	(minimalFooterExtension as unknown as (pi: unknown) => void)({
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
		registerCommand: (name: string, command: Command) => commands.set(name, command),
	});

	const render = (width = 120): string[] => {
		if (!footer) throw new Error("no custom footer installed");
		return footer(
			{ requestRender() {} },
			{ fg: (color: string, text: string) => `<${color}>${text}` },
			{
				getGitBranch: () => "main",
				getExtensionStatuses: () => new Map([["memory", "mem:reading-app 6m ago"]]),
				onBranchChange: () => () => {},
			},
		).render(width);
	};

	return {
		agentDir,
		notifications,
		start: () => handlers.get("session_start")?.({}, ctx),
		footer: (args: string) => commands.get("footer")?.handler(args, ctx),
		hasCustomFooter: () => footer !== undefined,
		render,
	};
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("minimal-footer builtin extension", () => {
	it("keeps the built-in footer until the user opts in", () => {
		const harness = createHarness({ provider: "anthropic-subscription", oauth: true });
		harness.start();
		expect(harness.hasCustomFooter()).toBe(false);
	});

	it("renders project, branch, tokens, billing and statuses in minimal mode", async () => {
		const harness = createHarness({ provider: "anthropic-subscription", oauth: true });
		harness.start();
		await harness.footer("minimal");
		expect(harness.render()).toEqual([
			"<dim>reading-app • main • 75K/1M",
			"<dim>billing: anthropic-subscription · subscription",
			"<dim>mem:reading-app 6m ago",
		]);
	});

	it("flags a metered API key as a warning", async () => {
		const harness = createHarness({ provider: "anthropic", oauth: false });
		harness.start();
		await harness.footer("minimal");
		expect(harness.render()[1]).toBe("<warning>billing: anthropic · API key (pay per token)");
	});

	it("persists the mode and toggles back to the built-in footer", async () => {
		const harness = createHarness({ provider: "anthropic", oauth: false });
		harness.start();
		await harness.footer("");
		expect(JSON.parse(readFileSync(join(harness.agentDir, "minimal-footer.json"), "utf8"))).toEqual({
			mode: "minimal",
		});
		await harness.footer("");
		expect(harness.hasCustomFooter()).toBe(false);
		expect(harness.notifications).toEqual(["Footer: minimal", "Footer: full"]);
	});

	it("rejects an unknown mode without changing the footer", async () => {
		const harness = createHarness({ provider: "anthropic", oauth: false });
		harness.start();
		await harness.footer("tiny");
		expect(harness.hasCustomFooter()).toBe(false);
		expect(harness.notifications).toEqual(['Unknown footer mode "tiny". Use full or minimal.']);
	});

	it("abbreviates token counts", () => {
		expect([999, 6_800, 546_000, 1_000_000, 1_500_000].map(formatFooterTokens)).toEqual([
			"999",
			"6.8K",
			"546K",
			"1M",
			"1.5M",
		]);
	});
});
