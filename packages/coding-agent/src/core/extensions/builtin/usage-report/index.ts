/**
 * /usage reports this session branch's assistant calls, tokens and cost by tool and by skill.
 */

import type { ExtensionAPI } from "../../types.ts";
import { buildUsageReport, formatUsageReport } from "./report.ts";

export default function usageReportExtension(pi: ExtensionAPI): void {
	pi.registerCommand("usage", {
		description: "Show calls, tokens and cost by tool and by skill for this session",
		handler: async (_args, ctx) => {
			const branch = await ctx.sessionManager.getFullBranch();
			ctx.ui.notify(formatUsageReport(buildUsageReport(branch)), "info");
		},
	});
}
