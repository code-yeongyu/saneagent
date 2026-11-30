import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "../types.ts";

const MODES = ["full", "minimal"] as const;
type FooterMode = (typeof MODES)[number];

const SETTINGS_FILE = "minimal-footer.json";

function isFooterMode(value: unknown): value is FooterMode {
	return typeof value === "string" && (MODES as readonly string[]).includes(value);
}

export function formatFooterTokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 1_000_000) return `${+(count / 1000).toFixed(count < 10_000 ? 1 : 0)}K`;
	return `${+(count / 1_000_000).toFixed(1)}M`;
}

function fit(text: string, width: number): string {
	return text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text;
}

/** Who pays for the next request: a subscription login (OAuth) or a metered API key. */
export function billingLine(
	ctx: Pick<ExtensionContext, "model" | "modelRegistry">,
): { text: string; metered: boolean } | undefined {
	const model = ctx.model;
	if (!model) return undefined;
	if (ctx.modelRegistry.isUsingOAuth(model)) {
		return { text: `billing: ${model.provider} · subscription`, metered: false };
	}
	return { text: `billing: ${model.provider} · API key (pay per token)`, metered: true };
}

export default function minimalFooter(pi: ExtensionAPI) {
	let settingsPath: string | undefined;

	const readMode = (): FooterMode => {
		if (!settingsPath || !existsSync(settingsPath)) return "full";
		const mode: unknown = JSON.parse(readFileSync(settingsPath, "utf8")).mode;
		return isFooterMode(mode) ? mode : "full";
	};

	const apply = (ctx: ExtensionContext, mode: FooterMode) => {
		if (mode === "full") {
			ctx.ui.setFooter(undefined);
			return;
		}
		const project = basename(ctx.cwd);
		ctx.ui.setFooter((tui, theme, footerData) => {
			const unsubscribe = footerData.onBranchChange(() => tui.requestRender());
			return {
				render(width: number): string[] {
					const usage = ctx.getContextUsage();
					const tokens = usage
						? `${usage.tokens === null ? "?" : formatFooterTokens(usage.tokens)}/${formatFooterTokens(usage.contextWindow)}`
						: undefined;
					const top = [project, footerData.getGitBranch(), tokens].filter(Boolean).join(" • ");
					const lines = [theme.fg("dim", fit(top, width))];
					const billing = billingLine(ctx);
					if (billing) lines.push(theme.fg(billing.metered ? "warning" : "dim", fit(billing.text, width)));
					const statuses = [...footerData.getExtensionStatuses().values()].join(" ");
					if (statuses) lines.push(theme.fg("dim", fit(statuses, width)));
					return lines;
				},
				invalidate() {},
				dispose: unsubscribe,
			};
		});
	};

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		settingsPath = join(ctx.agentDir, SETTINGS_FILE);
		apply(ctx, readMode());
	});

	pi.registerCommand("footer", {
		description: "Switch the footer between full and minimal (project, branch, tokens, billing, statuses)",
		argumentHint: "[full|minimal]",
		requiresArguments: false,
		getArgumentCompletions: (prefix) =>
			MODES.filter((m) => m.startsWith(prefix)).map((m) => ({ value: m, label: m })),
		handler: async (args, ctx) => {
			const wanted = args.trim();
			if (wanted && !isFooterMode(wanted)) {
				ctx.ui.notify(`Unknown footer mode "${wanted}". Use full or minimal.`, "error");
				return;
			}
			settingsPath ??= join(ctx.agentDir, SETTINGS_FILE);
			const mode: FooterMode = wanted ? (wanted as FooterMode) : readMode() === "minimal" ? "full" : "minimal";
			writeFileSync(settingsPath, `${JSON.stringify({ mode })}\n`);
			apply(ctx, mode);
			ctx.ui.notify(`Footer: ${mode}`, "info");
		},
	});
}
