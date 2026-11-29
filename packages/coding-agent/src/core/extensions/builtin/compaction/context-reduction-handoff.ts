import { SessionDisposedError } from "../../../session-read-errors.ts";
import type { ExtensionAPI, ExtensionContext } from "../../types.ts";

/** Own only the current branch's in-flight handoff, never a persisted request. */
export function createReductionHandoff(pi: ExtensionAPI, customInstructions: string) {
	let active: { sessionId: string; leaf: string | null } | undefined;
	const resumeAfterCompaction = async (ctx: ExtensionContext, request: { sessionId: string; leaf: string | null }) => {
		if (
			ctx.sessionManager.getSessionId() !== request.sessionId ||
			(request.leaf && !(await ctx.sessionManager.getBranch()).some((entry) => entry.id === request.leaf)) ||
			ctx.hasPendingMessages()
		)
			return;
		pi.sendMessage(
			{
				customType: "senpi.context-reduction.resume",
				content: "Continue the current task using the compacted context.",
				display: false,
			},
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	};
	return {
		isPending: () => active !== undefined,
		reset: () => {
			active = undefined;
		},
		request: (ctx: ExtensionContext) => {
			if (active) {
				ctx.abort("system");
				return;
			}
			const request = { sessionId: ctx.sessionManager.getSessionId(), leaf: ctx.sessionManager.getLeafId() };
			active = request;
			ctx.compact({
				customInstructions,
				onError: () => {
					if (active === request) active = undefined;
				},
				onComplete: () => {
					if (active !== request) return;
					active = undefined;
					// A session closed while its branch was read has nothing left to resume.
					void resumeAfterCompaction(ctx, request).catch((error: unknown) => {
						if (!(error instanceof SessionDisposedError)) throw error;
					});
				},
			});
		},
	};
}
