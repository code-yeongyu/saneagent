import { SessionDisposedError } from "../session-read-errors.ts";
import { type ExtensionHandlerBudget, runBudgetedHandler } from "./handler-budget.ts";
import { StaleExtensionContextError } from "./stale-context-error.ts";

/** One extension's `session_shutdown` handler, bound to the event and the context it runs with. */
export interface RetirementShutdownCall {
	readonly extensionPath: string;
	readonly call: (signal: AbortSignal) => unknown;
}

/**
 * `session_shutdown` for a generation retired without one: a bare `AgentSession.dispose()` (senpi#7785).
 * Retirement is synchronous, so every handler starts now, in order, while its ctx is still live: each handler's
 * synchronous part, where extensions stop their timers, listeners and watchers, runs before the generation goes
 * stale. The returned promise settles once every handler has settled or used up the shutdown handler budget, so a
 * disposer can wait for the remainder (`AgentSession.whenToolChildClosed()`). In that remainder a stale ctx or a
 * disposed session only says the session it served is gone, so those errors are dropped; any other failure, and a
 * handler past its budget, is reported.
 */
export function startShutdownHandlersOnRetirement(
	calls: readonly RetirementShutdownCall[],
	budget: ExtensionHandlerBudget,
	report: (extensionPath: string, error: unknown) => void,
): Promise<void> {
	const settled = calls.map(async ({ extensionPath, call }) => {
		const outcome = await runBudgetedHandler({ extensionPath, event: "session_shutdown", budget, run: call });
		if (outcome.kind === "timed_out")
			report(extensionPath, new Error(`handler timed out after ${budget.timeoutMs}ms`));
		if (outcome.kind !== "failed") return;
		if (outcome.error instanceof StaleExtensionContextError || outcome.error instanceof SessionDisposedError) return;
		report(extensionPath, outcome.error);
	});
	return Promise.all(settled).then(() => undefined);
}
