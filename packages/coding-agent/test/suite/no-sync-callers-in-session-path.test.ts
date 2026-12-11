import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { auditSyncCallers, type SyncCallerEdge, syncCallerKey } from "./session-path-sync-callers.ts";

/**
 * `no-sync-in-session-path.test.ts` holds every synchronous call SITE to its ledger and baseline, so a new caller of a
 * function that already does sync work passes it unseen (a settings manager whose constructor started reading the trust
 * store through `getNearestEntry` added a lock and a file read to every per-turn reader). This audit holds the CALLS INTO
 * such functions to a frozen, shrink-only ledger: a new (callee, caller) pair or a higher count fails, and so does an
 * entry that no longer occurs. An entry added after the freeze names its reason.
 */
const packageRoot = resolve(import.meta.dirname, "../..");
const ledgerPath = resolve(import.meta.dirname, "no-sync-in-session-path.callers.json");
const ledger = z
	.object({
		documentation: z.string().min(1),
		reasons: z.record(z.string(), z.string().min(1)),
		edges: z.record(z.string(), z.number().int().positive()),
	})
	.parse(JSON.parse(readFileSync(ledgerPath, "utf-8")));

function drift(edges: readonly SyncCallerEdge[]): { addingIsForbidden: string[]; removeFromLedger: string[] } {
	const live = new Map(edges.map((edge) => [syncCallerKey(edge), edge.count]));
	const frozen = new Map(Object.entries(ledger.edges));
	return {
		addingIsForbidden: [...live]
			.filter(([key, count]) => count > (frozen.get(key) ?? 0))
			.map(([key, count]) => `${key} (x${count}, ledger x${frozen.get(key) ?? 0})`),
		removeFromLedger: [...frozen]
			.filter(([key, count]) => (live.get(key) ?? 0) < count)
			.map(([key, count]) => `${key} (ledger x${count}, now x${live.get(key) ?? 0})`),
	};
}

describe("no new call into synchronous work on the RPC session path", () => {
	let edges: readonly SyncCallerEdge[];
	let withFixture: readonly SyncCallerEdge[];

	beforeAll(() => {
		edges = auditSyncCallers({ packageRoot });
		const fixture = resolve(import.meta.dirname, "fixtures/session-path-sync-caller-fixture.ts");
		withFixture = auditSyncCallers({ packageRoot, extraRoots: [fixture] });
	}, 360_000);

	it("holds every call into a function that reaches sync work to the frozen, shrink-only ledger", () => {
		expect(
			drift(edges),
			"sync caller drift: a call under addingIsForbidden reaches synchronous work from a new place (make it asynchronous, or pass what it reads in); entries under removeFromLedger must be lowered or deleted in no-sync-in-session-path.callers.json",
		).toEqual({ addingIsForbidden: [], removeFromLedger: [] });
	});

	it("gives a reason only for edges the ledger holds", () => {
		expect(Object.keys(ledger.reasons).filter((key) => !(key in ledger.edges))).toEqual([]);
	});

	it("fails on a new caller of a function that reads the trust store synchronously, with no sync call of its own", () => {
		expect(drift(withFixture).addingIsForbidden).toEqual([
			"src/core/trust-manager.ts getNearestEntry <- test/suite/fixtures/session-path-sync-caller-fixture.ts fixtureTrustRead (x1, ledger x0)",
		]);
	});
});
