import { SessionDisposedError } from "../session-read-errors.ts";
import { StaleExtensionContextError } from "./stale-context-error.ts";

/** One extension's `session_shutdown` handler, bound to the event and the context it runs with. */
export interface RetirementShutdownCall {
	readonly extensionPath: string;
	readonly call: () => unknown;
}

/**
 * `session_shutdown` for a generation retired without one: a bare `AgentSession.dispose()` (senpi#7785).
 * Retirement is synchronous, so every handler starts now, in order, while its ctx is still live, and nothing
 * waits for it. Each handler's synchronous part, where extensions stop their timers, listeners and watchers,
 * therefore runs before the generation goes stale. An asynchronous remainder runs on after retirement: a stale
 * ctx or a disposed session there only says the session it served is gone, so those errors are dropped and any
 * other failure is reported.
 */
export function startShutdownHandlersOnRetirement(
	calls: readonly RetirementShutdownCall[],
	report: (extensionPath: string, error: unknown) => void,
): void {
	for (const { extensionPath, call } of calls) {
		const settle = (error: unknown) => {
			if (error instanceof StaleExtensionContextError || error instanceof SessionDisposedError) return;
			report(extensionPath, error);
		};
		try {
			void Promise.resolve(call()).catch(settle);
		} catch (error) {
			settle(error);
		}
	}
}
