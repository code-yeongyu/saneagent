/**
 * senpi#5100: account lists never round a window that is not used up to "100% used" and never print `NaN` for a
 * reading time that does not parse, and the per-session account memories (headroom moves, round-robin turns) stay
 * bounded on a long-lived host.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CredentialSlotRepository } from "../../../src/core/credential-pool/state-store.ts";
import { MAX_ROUND_ROBIN_SESSIONS, roundRobinState } from "../../../src/core/credential-pool/round-robin-state.ts";
import {
	MAX_HEADROOM_SESSIONS,
	rememberedHeadroomAccount,
	rememberHeadroomAccount,
} from "../../../src/core/credential-pool/session-slot.ts";
import { renderAccountList } from "../../../src/core/extensions/builtin/account-list-view.ts";
import type { AccountLimits } from "../../../src/core/subscription-limits/limit-store.ts";
import { describeAccountLimits } from "../../../src/core/subscription-limits/limit-summary.ts";

const NOW = Date.parse("2026-12-05T12:00:00.000Z");

function limits(usedPercent: number, reportedAt: string): AccountLimits {
	return {
		provider: "chatgpt-subscription",
		account: "work",
		windows: [{ id: "codex:primary", label: "5h", usedPercent }],
		reportedAt,
	};
}

describe("account list limit wording (senpi#5100)", () => {
	it.each([
		["a window just short of full", 99.6, "2026-12-05T11:58:00.000Z", "99% used", "2 min ago"],
		["a reading time that does not parse", 40, "not-a-time", "40% used", "unknown"],
	])("%s", (_name, usedPercent, reportedAt, used, age) => {
		const reading = limits(usedPercent, reportedAt);
		const summary = describeAccountLimits(reading, NOW);
		const list = renderAccountList(
			"Accounts",
			[{ label: "work", tags: [], status: ["available"], limits: reading }],
			[],
			NOW,
		);

		expect(summary).toContain(`5h ${used}`);
		expect(list).toContain(used);
		expect(list).toContain(age);
		expect(`${summary}\n${list}`).not.toContain("NaN");
		expect(`${summary}\n${list}`).not.toContain("100% used");
	});
});

describe("per-session account memories stay bounded (senpi#5100)", () => {
	it("forgets the least recently moved session once a repository remembers too many headroom moves", () => {
		// The memory is keyed by the repository object; nothing here reads or writes its file.
		const repository = new CredentialSlotRepository(join(tmpdir(), "senpi-5100-unused-state.json"));
		for (let index = 0; index <= MAX_HEADROOM_SESSIONS; index++) {
			rememberHeadroomAccount(repository, "p", `session-${index}`, "spare");
			// Moving session 0, the oldest entry, again makes it recent: only a recency refresh keeps it, so session 1
			// is the one forgotten. A first-in-first-out memory would forget session 0 instead.
			if (index === MAX_HEADROOM_SESSIONS - 1) rememberHeadroomAccount(repository, "p", "session-0", "other");
		}

		expect(rememberedHeadroomAccount(repository, "p", "session-0")).toBe("other");
		expect(rememberedHeadroomAccount(repository, "p", "session-1")).toBeUndefined();
		expect(rememberedHeadroomAccount(repository, "p", `session-${MAX_HEADROOM_SESSIONS}`)).toBe("spare");
	});

	it("forgets the least recently used round-robin turn once a provider holds too many", () => {
		const provider = "senpi-5100-round-robin";
		const first = roundRobinState.session(provider, "session-0");
		const kept = roundRobinState.session(provider, "session-1");
		for (let index = 2; index <= MAX_ROUND_ROBIN_SESSIONS; index++) {
			roundRobinState.session(provider, `session-${index}`);
			// Touching session 0, the oldest entry, keeps it; a first-in-first-out memory would evict it here.
			if (index === MAX_ROUND_ROBIN_SESSIONS - 1) roundRobinState.session(provider, "session-0");
		}

		expect(roundRobinState.session(provider, "session-0")).toBe(first);
		expect(roundRobinState.session(provider, "session-1")).not.toBe(kept);
	});
});
