import type { RetrySettings } from "./retry-fallback/settings.ts";

/**
 * Every `retry` key, marked true when a copy at the top level of a settings file can only be a misplaced `retry` key
 * (senpi#6673). Nothing reads `retry` keys at the top level, so a misplaced one silently left the shipped default in
 * force. Generic names (`enabled`, `provider`) and names a top-level setting already owns (`providers`) stay false: a
 * "did you mean" there would point at the wrong section. `satisfies` fails the build when `RetrySettings` gains a key.
 */
const RETRY_KEY_HINTS = {
	enabled: false,
	maxRetries: true,
	baseDelayMs: true,
	maxAgentDelayMs: true,
	provider: false,
	providers: false,
	modelFallback: true,
	fallbackChains: true,
	fallbackRevertPolicy: true,
	modelConfigFallback: true,
	abortServerSideFallback: true,
	hintedWaitCapMs: true,
	probeBackMaxMs: true,
} as const satisfies Record<keyof RetrySettings, boolean>;

function isMisplacedRetryKey(key: string): boolean {
	return Object.hasOwn(RETRY_KEY_HINTS, key) && RETRY_KEY_HINTS[key as keyof RetrySettings];
}

/** One warning per top-level key of a parsed settings scope that belongs under `retry`. The key stays ignored. */
export function misplacedSettingsKeyWarnings(settings: object): Error[] {
	return Object.keys(settings)
		.filter(isMisplacedRetryKey)
		.map(
			(key) =>
				new Error(
					`Top-level setting "${key}" is ignored: it is read only under "retry". Did you mean "retry.${key}"?`,
				),
		);
}
