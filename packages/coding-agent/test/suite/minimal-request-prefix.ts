/**
 * Pressure fixtures size their context windows, reserves and seeded usage for the transcript they drive. Since
 * senpi#3159 a projected admission (no trusted usage: a new session, after compaction, after a context edit) also
 * counts the request prefix - the system prompt and tool schemas the next provider request carries. A fixture whose
 * subject is not that prefix runs with a one-line loader system prompt and only the tools it declares, so the prefix
 * stays a few tokens and every number the fixture was written against keeps its meaning.
 */
import { createHarness, type Harness, type HarnessOptions } from "./harness.ts";

const MINIMAL_SYSTEM_PROMPT = "You are a test assistant.";

export function createHarnessWithMinimalRequestPrefix(options: HarnessOptions): Promise<Harness> {
	return createHarness({ loaderSystemPrompt: MINIMAL_SYSTEM_PROMPT, tools: [], ...options });
}
