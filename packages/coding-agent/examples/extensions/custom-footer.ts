/**
 * Custom Footer Extension - demonstrates ctx.ui.setFooter()
 *
 * footerData exposes data not otherwise accessible:
 * - getGitBranch(): current git branch
 * - getExtensionStatuses(): texts from ctx.ui.setStatus()
 *
 * Token stats come from ctx.sessionManager/ctx.model (already accessible).
 */

import type { ExtensionAPI, ExtensionContext } from "@code-yeongyu/senpi";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

interface BranchUsage {
	readonly input: number;
	readonly output: number;
	readonly cost: number;
}

async function branchUsage(sessionManager: ExtensionContext["sessionManager"]): Promise<BranchUsage> {
	let input = 0;
	let output = 0;
	let cost = 0;
	for (const e of await sessionManager.getBranch()) {
		if (e.type === "message" && e.message.role === "assistant") {
			const m = e.message as AssistantMessage;
			input += m.usage.input;
			output += m.usage.output;
			cost += m.usage.cost.total;
		}
	}
	return { input, output, cost };
}

export default function (pi: ExtensionAPI) {
	let enabled = false;
	// render() is synchronous and session reads are not, so the totals are read ahead and refreshed when they change.
	let refreshUsage: (() => void) | undefined;
	pi.on("message_end", async () => refreshUsage?.());
	pi.on("session_tree", async () => refreshUsage?.());

	pi.registerCommand("footer", {
		description: "Toggle custom footer",
		handler: async (_args, ctx) => {
			enabled = !enabled;

			if (enabled) {
				ctx.ui.setFooter((tui, theme, footerData) => {
					let usage: BranchUsage = { input: 0, output: 0, cost: 0 };
					let disposed = false;
					const refresh = () => {
						void branchUsage(ctx.sessionManager).then(
							(next) => {
								if (disposed) return;
								usage = next;
								tui.requestRender();
							},
							(error: unknown) => {
								// The session may close while the read is pending; nothing is left to render then.
								if (!(error instanceof Error && error.name === "SessionDisposedError")) throw error;
							},
						);
					};
					refreshUsage = refresh;
					refresh();
					const unsub = footerData.onBranchChange(() => tui.requestRender());

					return {
						dispose() {
							disposed = true;
							if (refreshUsage === refresh) refreshUsage = undefined;
							unsub();
						},
						invalidate() {},
						render(width: number): string[] {
							const { input, output, cost } = usage;

							// Get git branch (not otherwise accessible)
							const branch = footerData.getGitBranch();
							const fmt = (n: number) => (n < 1000 ? `${n}` : `${(n / 1000).toFixed(1)}k`);

							const left = theme.fg("dim", `↑${fmt(input)} ↓${fmt(output)} $${cost.toFixed(3)}`);
							const branchStr = branch ? ` (${branch})` : "";
							const right = theme.fg("dim", `${ctx.model?.id || "no-model"}${branchStr}`);

							const pad = " ".repeat(Math.max(1, width - visibleWidth(left) - visibleWidth(right)));
							return [truncateToWidth(left + pad + right, width)];
						},
					};
				});
				ctx.ui.notify("Custom footer enabled", "info");
			} else {
				ctx.ui.setFooter(undefined);
				ctx.ui.notify("Default footer restored", "info");
			}
		},
	});
}
