import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	appendRetryAfterMsMarker,
	extract429RetryAfterMs,
	parseRetryAfterMsMarker,
	type RetryHintInput,
} from "../src/utils/retry-hint.ts";

/* ---------- helpers ---------- */

function headers(obj: Record<string, string>): Headers {
	return new Headers(obj);
}

const NOW = 1_700_000_000_000; // fixed epoch ms for deterministic tests

function epochSeconds(offsetSeconds: number): string {
	return String(Math.floor(NOW / 1000) + offsetSeconds);
}

type HintCase = [title: string, input: RetryHintInput, expected: number | undefined, nowMs?: number];

function itExtracts(cases: HintCase[]): void {
	it.each(cases)("%s", (_title, input, expected, nowMs) => {
		expect(extract429RetryAfterMs(input, nowMs ?? NOW)).toBe(expected);
	});
}

/* ---------- 1. Eligibility gate ---------- */

describe("eligibility gate", () => {
	itExtracts([
		[
			"429 status with generic body + retry-after header -> hint from header",
			{ status: 429, headers: headers({ "retry-after": "1258" }), bodyText: '{"error":"rate limited"}' },
			1_258_000,
		],
		[
			"body rate_limit_error type on 200 SSE -> eligible, prose hint read",
			{
				status: 200,
				headers: new Headers(),
				bodyText:
					'{"error":{"type":"rate_limit_error","message":"All tokens rate limited, try again in 20 seconds"}}',
			},
			20_000,
		],
		[
			"500 with 'try again in 20 seconds' prose -> NOT eligible -> undefined",
			{ status: 500, headers: new Headers(), bodyText: "try again in 20 seconds" },
			undefined,
		],
		[
			"503 + prose -> undefined",
			{ status: 503, headers: new Headers(), bodyText: "try again in 30 seconds" },
			undefined,
		],
		[
			"429 status with no hint anywhere -> undefined",
			{ status: 429, headers: new Headers(), bodyText: "rate limited" },
			undefined,
		],
		[
			"200 with rate_limit_exceeded type code -> eligible, prose hint read",
			{
				status: 200,
				headers: new Headers(),
				bodyText: '{"error":{"type":"rate_limit_exceeded","message":"try again in 20 seconds"}}',
			},
			20_000,
		],
		[
			"200 with resource_exhausted type -> eligible, prose hint read",
			{
				status: 200,
				headers: new Headers(),
				bodyText: '{"error":{"type":"resource_exhausted","message":"try again in 20 seconds"}}',
			},
			20_000,
		],
		[
			"200 with too_many_requests code string -> eligible, prose hint read",
			{
				status: 200,
				headers: new Headers(),
				bodyText: '{"error":{"code":"too_many_requests","message":"try again in 20 seconds"}}',
			},
			20_000,
		],
		[
			"200 with numeric code 429 -> eligible, prose hint read",
			{
				status: 200,
				headers: new Headers(),
				bodyText: '{"error":{"code":429,"message":"try again in 20 seconds"}}',
			},
			20_000,
		],
		[
			"200 with standalone text marker 'rate limit exceeded' -> eligible, prose hint read",
			{ status: 200, headers: new Headers(), bodyText: "rate limit exceeded, try again in 20 seconds" },
			20_000,
		],
	]);
});

/* ---------- 2. retry-after-ms header (highest precedence) ---------- */

describe("retry-after-ms header", () => {
	itExtracts([
		["strict integer", { status: 429, headers: headers({ "retry-after-ms": "5000" }), bodyText: "" }, 5000],
		["strict decimal ceil", { status: 429, headers: headers({ "retry-after-ms": "2.3" }), bodyText: "" }, 3],
		[
			"malformed 'later' falls through to retry-after: 12 -> 12000",
			{ status: 429, headers: headers({ "retry-after-ms": "later", "retry-after": "12" }), bodyText: "" },
			12_000,
		],
		[
			"'12junk' is malformed (strict full-string) -> falls through",
			{ status: 429, headers: headers({ "retry-after-ms": "12junk", "retry-after": "5" }), bodyText: "" },
			5_000,
		],
		[
			"explicit zero beats lower-precedence positive prose 30s",
			{ status: 429, headers: headers({ "retry-after-ms": "0" }), bodyText: "try again in 30 seconds" },
			0,
		],
	]);
});

/* ---------- 3. retry-after header (delta-seconds or HTTP-date) ---------- */

describe("retry-after header", () => {
	itExtracts([
		[
			"integer delta-seconds",
			{ status: 429, headers: headers({ "retry-after": "1258" }), bodyText: "generic" },
			1_258_000,
		],
		[
			"explicit zero beats prose 30s",
			{ status: 429, headers: headers({ "retry-after": "0" }), bodyText: "try again in 30 seconds" },
			0,
		],
		[
			"0.5 is malformed (strict integer) -> falls through",
			{ status: 429, headers: headers({ "retry-after": "0.5" }), bodyText: "" },
			undefined,
		],
		// Server Date is 22:13:20Z (= NOW) and Retry-After is 60s later; the local clock is skewed one hour ahead.
		[
			"HTTP-date with skewed local clock using Date header",
			{
				status: 429,
				headers: headers({
					date: "Tue, 14 Nov 2023 22:13:20 GMT",
					"retry-after": "Tue, 14 Nov 2023 22:14:20 GMT",
				}),
				bodyText: "",
			},
			60_000,
			NOW + 3_600_000,
		],
		// NOW is 22:13:20 UTC, after the 22:00:00 Retry-After date.
		[
			"HTTP-date without Date header uses nowMs, clamps past to 0",
			{ status: 429, headers: headers({ "retry-after": "Tue, 14 Nov 2023 22:00:00 GMT" }), bodyText: "" },
			0,
		],
		[
			"HTTP-date IMF-fixdate format",
			{
				status: 429,
				headers: headers({
					date: "Tue, 14 Nov 2023 22:13:20 GMT",
					"retry-after": "Tue, 14 Nov 2023 22:14:30 GMT",
				}),
				bodyText: "",
			},
			70_000,
		],
		[
			"malformed retry-after 'abc' falls through to x-ratelimit-reset",
			{
				status: 429,
				headers: headers({ "retry-after": "abc", "x-ratelimit-reset": epochSeconds(10) }),
				bodyText: "",
			},
			10_000,
		],
	]);
});

/* ---------- 4. x-ratelimit-reset* headers (epoch seconds, max-wins) ---------- */

describe("x-ratelimit-reset headers", () => {
	itExtracts([
		[
			"reset-requests +5s and reset-tokens +60s -> 60_000 (max wins)",
			{
				status: 429,
				headers: headers({
					"x-ratelimit-reset-requests": epochSeconds(5),
					"x-ratelimit-reset-tokens": epochSeconds(60),
				}),
				bodyText: "",
			},
			60_000,
		],
		[
			"x-ratelimit-reset (bare) epoch seconds",
			{ status: 429, headers: headers({ "x-ratelimit-reset": epochSeconds(30) }), bodyText: "" },
			30_000,
		],
		[
			"past epoch clamps to 0",
			{ status: 429, headers: headers({ "x-ratelimit-reset": epochSeconds(-100) }), bodyText: "" },
			0,
		],
		[
			"malformed epoch 'soon' falls through",
			{
				status: 429,
				headers: headers({ "x-ratelimit-reset": "soon", "x-ratelimit-reset-tokens": epochSeconds(5) }),
				bodyText: "",
			},
			5_000,
		],
	]);
});

/* ---------- 5. JSON retryDelay strings (recursive, max-wins, numeric rejected) ---------- */

describe("JSON retryDelay", () => {
	itExtracts([
		[
			'{"retryDelay":"0.25s"} -> 250',
			{ status: 429, headers: new Headers(), bodyText: '{"retryDelay":"0.25s"}' },
			250,
		],
		[
			'{"retryDelay":"45s"} -> 45000',
			{ status: 429, headers: new Headers(), bodyText: '{"retryDelay":"45s"}' },
			45_000,
		],
		[
			'{"retryDelay":"2m"} -> 120000',
			{ status: 429, headers: new Headers(), bodyText: '{"retryDelay":"2m"}' },
			120_000,
		],
		[
			'{"retryDelay":"500ms"} -> 500',
			{ status: 429, headers: new Headers(), bodyText: '{"retryDelay":"500ms"}' },
			500,
		],
		[
			'{"retryDelay":500} numeric -> rejected, falls through',
			{ status: 429, headers: new Headers(), bodyText: '{"retryDelay":500}' },
			undefined,
		],
		[
			'{"retryDelay":"soon"} no unit match -> rejected',
			{ status: 429, headers: new Headers(), bodyText: '{"retryDelay":"soon"}' },
			undefined,
		],
		[
			"nested JSON max-wins: {outer:{retryDelay:5s}, inner:{retryDelay:60s}}",
			{ status: 429, headers: new Headers(), bodyText: '{"a":{"retryDelay":"5s"},"b":{"retryDelay":"60s"}}' },
			60_000,
		],
		[
			"retryDelay in array elements",
			{ status: 429, headers: new Headers(), bodyText: '[{"retryDelay":"3s"},{"retryDelay":"10s"}]' },
			10_000,
		],
		[
			"SSE data: payload with retryDelay 45s -> 45000",
			{ status: 200, headers: new Headers(), bodyText: 'data: {"retryDelay":"45s"}\n\n' },
			45_000,
		],
		[
			"SSE data: payload with rate_limit_error body and retryDelay",
			{
				status: 200,
				headers: new Headers(),
				bodyText: 'data: {"error":{"type":"rate_limit_error"},"retryDelay":"45s"}\n\n',
			},
			45_000,
		],
	]);
});

/* ---------- 6. Body prose patterns ---------- */

describe("body prose", () => {
	itExtracts([
		[
			"ms-marker: 'retry-after-ms: 5000'",
			{ status: 429, headers: new Headers(), bodyText: "error: retry-after-ms: 5000" },
			5000,
		],
		[
			"seconds-marker: 'retry-after: 30'",
			{ status: 429, headers: new Headers(), bodyText: "retry-after: 30" },
			30_000,
		],
		[
			"relative prose: 'try again in 20 seconds'",
			{ status: 429, headers: new Headers(), bodyText: "try again in 20 seconds" },
			20_000,
		],
		[
			"relative prose: 'retry in 5 seconds'",
			{ status: 429, headers: new Headers(), bodyText: "retry in 5 seconds" },
			5_000,
		],
		[
			"relative prose: 'wait after 10 seconds'",
			{ status: 429, headers: new Headers(), bodyText: "wait after 10 seconds" },
			10_000,
		],
		[
			"relative prose with minutes: 'try again in 3 minutes'",
			{ status: 429, headers: new Headers(), bodyText: "try again in 3 minutes" },
			180_000,
		],
		[
			"relative prose with ms: 'try again in 500 ms'",
			{ status: 429, headers: new Headers(), bodyText: "try again in 500 ms" },
			500,
		],
		// 2023-11-14T22:14:20Z = 1700000060000, which is 60s after NOW
		[
			"resets at <ISO8601-with-tz>",
			{ status: 429, headers: new Headers(), bodyText: "rate limit resets at 2023-11-14T22:14:20Z" },
			60_000,
		],
		[
			"resets at <ISO8601-with-tz> past -> 0",
			{ status: 429, headers: new Headers(), bodyText: "rate limit resets at 2023-11-14T22:00:00Z" },
			0,
		],
		[
			"ms-marker beats seconds-marker (precedence)",
			{ status: 429, headers: new Headers(), bodyText: "retry-after: 30 retry-after-ms: 5000" },
			5000,
		],
	]);
});

/* ---------- 6a. Wall-clock reset prose (senpi#1771, senpi#5097) ---------- */

describe("zoned clock reset prose (senpi#1771)", () => {
	// 2024-03-10 05:00Z is midnight EST; New York moves to EDT (UTC-4) at 2am that day, so 3am is 07:00Z.
	// Read with the pre-switch offset (one pass) it would land an hour late, at 08:00Z.
	const BEFORE_SPRING_FORWARD = Date.UTC(2024, 2, 10, 5, 0, 0);
	const THREE_AM_EDT = Date.UTC(2024, 2, 10, 7, 0, 0);

	itExtracts([
		// 2023-11-14T22:13:20Z = 2023-11-15 07:13:20 in Asia/Seoul (UTC+9, no DST).
		[
			"429 + 'resets 12am (Asia/Seoul)' -> until the next Seoul midnight",
			{ status: 429, bodyText: "You've hit your session limit \u00b7 resets 12am (Asia/Seoul)" },
			Date.UTC(2023, 10, 15, 15, 0, 0) - NOW,
		],
		[
			"429 + 'resets Nov 20, 9am (UTC)' -> until that day and hour",
			{ status: 429, bodyText: "You've hit your weekly limit \u00b7 resets Nov 20, 9am (UTC)" },
			Date.UTC(2023, 10, 20, 9, 0, 0) - NOW,
		],
		[
			"a clock time in prose without a rate-limit signal stays ineligible",
			{ status: 500, bodyText: "resets 12am (Asia/Seoul)" },
			undefined,
		],
		[
			"a zoned reset across a DST change uses the offset in force at the reset",
			{ status: 429, bodyText: "You've hit your limit \u00b7 resets 3am (America/New_York)" },
			THREE_AM_EDT - BEFORE_SPRING_FORWARD,
			BEFORE_SPRING_FORWARD,
		],
	]);

	describe("a reset with no zone reads in the host's zone", () => {
		const savedTz = process.env.TZ;
		beforeAll(() => {
			process.env.TZ = "America/New_York";
		});
		afterAll(() => {
			if (savedTz === undefined) delete process.env.TZ;
			else process.env.TZ = savedTz;
		});

		it("'resets 3am' on a New York host -> 3am New York time, DST included", () => {
			const result = extract429RetryAfterMs(
				{ status: 429, bodyText: "You've hit your limit \u00b7 resets 3am" },
				BEFORE_SPRING_FORWARD,
			);
			expect(result).toBe(THREE_AM_EDT - BEFORE_SPRING_FORWARD);
		});
	});
});

/* ---------- 7. Precedence: explicit zero beats lower-precedence positive ---------- */

describe("explicit zero precedence", () => {
	itExtracts([
		[
			"retry-after-ms: 0 + retry-after: 60 -> 0 (higher precedence wins with zero)",
			{ status: 429, headers: headers({ "retry-after-ms": "0", "retry-after": "60" }), bodyText: "" },
			0,
		],
		[
			"x-ratelimit-reset epoch now + retryDelay 5s -> 0 (epoch now = 0 delta, beats retryDelay)",
			{ status: 429, headers: headers({ "x-ratelimit-reset": epochSeconds(0) }), bodyText: '{"retryDelay":"5s"}' },
			0,
		],
	]);
});

/* ---------- 8. Malformed / adversarial inputs ---------- */

describe("malformed and adversarial inputs", () => {
	itExtracts([
		["garbage body text -> undefined", { status: 429, headers: new Headers(), bodyText: "asdfghjkl" }, undefined],
		["empty body -> undefined", { status: 429, headers: new Headers(), bodyText: "" }, undefined],
		[
			"garbage JSON object -> undefined",
			{ status: 429, headers: new Headers(), bodyText: '{"foo":"bar","baz":[1,2,3]}' },
			undefined,
		],
		[
			"bodyText with retryDelay in a string value (not key) -> undefined",
			{ status: 429, headers: new Headers(), bodyText: '{"message":"retryDelay is unknown"}' },
			undefined,
		],
		[
			"deeply nested retryDelay max-wins",
			{
				status: 429,
				headers: new Headers(),
				bodyText: '{"a":{"b":{"c":{"retryDelay":"1s"}},"d":{"retryDelay":"100s"}}}',
			},
			100_000,
		],
		[
			"retryDelay with both s and ms: 45s and 500ms -> max 45000",
			{ status: 429, headers: new Headers(), bodyText: '{"a":{"retryDelay":"45s"},"b":{"retryDelay":"500ms"}}' },
			45_000,
		],
	]);

	it("nowMs default (no parameter) returns a number when hint exists", () => {
		const result = extract429RetryAfterMs({ status: 429, headers: headers({ "retry-after": "5" }), bodyText: "" });
		expect(result).toBe(5_000);
	});
});

/* ---------- 9. Marker helpers ---------- */

describe("appendRetryAfterMsMarker", () => {
	it.each([
		["appends marker to message", 1258000, "rate limited (retry-after-ms: 1258000)"],
		["appends marker with zero", 0, "rate limited (retry-after-ms: 0)"],
	] as const)("%s", (_title, hintMs, expected) => {
		expect(appendRetryAfterMsMarker("rate limited", hintMs)).toBe(expected);
	});
});

describe("parseRetryAfterMsMarker", () => {
	it.each([
		["parses marker from message", "rate limited (retry-after-ms: 1258000)", 1_258_000],
		["parses zero marker", "rate limited (retry-after-ms: 0)", 0],
		["returns undefined when no marker", "rate limited", undefined],
	] as const)("%s", (_title, message, expected) => {
		expect(parseRetryAfterMsMarker(message)).toBe(expected);
	});

	it("round-trip: append then parse", () => {
		const msg = appendRetryAfterMsMarker("some error", 45000);
		expect(parseRetryAfterMsMarker(msg)).toBe(45_000);
	});
});

describe("limit reset prose", () => {
	it("a rate-limited body that says its limit resets in N minutes yields that window (senpi#2660)", () => {
		const bodyText =
			"Devin stream error resource_exhausted: Reached free model rate limit. Upgrade to Max for higher limits, or switch to a different model. Your limit will reset in 9 minutes (at 16:56 UTC).";
		expect(extract429RetryAfterMs({ bodyText })).toBe(9 * 60_000);
	});

	it("a non-rate-limited body that mentions a reset is not a hint", () => {
		expect(extract429RetryAfterMs({ status: 500, bodyText: "cache will reset in 5 minutes" })).toBeUndefined();
	});
});
