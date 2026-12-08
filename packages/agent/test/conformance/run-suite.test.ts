// senpi#4726: the suite runner, its host report, and the CONFORMANCE_HOST host run.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as conformanceExport from "../../src/conformance/index.ts";
import { buildManifest, type ConformanceManifest, findImplementationGaps } from "../../src/conformance/mapping.ts";
import { CONFORMANCE_REGISTRY } from "../../src/conformance/registry.ts";
import { type CaseImplementation, type ConformanceHost, runSuite } from "../../src/conformance/runner.ts";
import { KILL_STORE_CASES } from "../../src/durable/testing/kill-store.ts";
import { KILL_WAKE_CASES } from "../../src/durable/testing/kill-wake.ts";
import { MULTI_HOST_CASES } from "../../src/durable/testing/multi-host-cases.ts";
import { STORE_CASES } from "../../src/durable/testing/store-cases.ts";
import { WAKE_CASES } from "../../src/durable/testing/wake-cases.ts";
import { EPOCH_CASES } from "../../src/execution/testing/epoch-cases.ts";
import { FAULT_HAND_CASES } from "../../src/execution/testing/fault-hand-cases.ts";
import { KILL_EPOCH_CASES } from "../../src/execution/testing/kill-epoch.ts";
import { MULTI_EPOCH_CASES } from "../../src/execution/testing/multi-epoch-cases.ts";
import { KILL_HAND_CASES } from "../../src/execution/testing/kill-hand.ts";
import { KILL_HOOK_CASES } from "../../src/execution/testing/kill-hook.ts";
import { BATCH_CASES } from "../../src/execution/testing/batch-cases.ts";
import { KILL_BATCH_CASES } from "../../src/execution/testing/kill-batch.ts";
import { MULTI_SEQ_CASES } from "../../src/execution/testing/multi-seq-cases.ts";
import { SEQ_CASES } from "../../src/execution/testing/seq-cases.ts";
import { CONSENT_CASES } from "../../src/execution/testing/consent-cases.ts";
import { NEST_CASES } from "../../src/execution/testing/nest-cases.ts";
import { CANCEL_CASES } from "../../src/execution/testing/cancel-cases.ts";
import { KILL_NEST_CASES } from "../../src/execution/testing/kill-nest.ts";
import { WAKE_EXEC_CASES } from "../../src/execution/testing/wake-exec-cases.ts";
import { KILL_WAKEX_CASES } from "../../src/execution/testing/kill-wakex.ts";
import { LIFECYCLE_CASES } from "../../src/execution/testing/lifecycle-cases.ts";
import { SCOPE_CASES } from "../../src/execution/testing/scope-cases.ts";
import { MULTI_LIFECYCLE_CASES } from "../../src/execution/testing/multi-lifecycle-cases.ts";
import { KILL_LEDGER_CASES } from "../../src/execution/testing/kill-ledger.ts";
import { LEDGER_CASES } from "../../src/execution/testing/ledger-cases.ts";
import { MULTI_HAND_CASES } from "../../src/execution/testing/multi-hand-cases.ts";
import { FAULT_TRANSPORT_CASES } from "../../src/transport/testing/fault-cases.ts";
import { MULTI_CASES } from "../../src/transport/testing/multi-cases.ts";
import { TRANSPORT_CASES } from "../../src/transport/testing/transport-cases.ts";
import type { BunSqliteHostAdapters } from "./hosts/bun-sqlite.ts";

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const readRepoFile = async (path: string): Promise<Uint8Array> => readFile(`${REPO_ROOT}${path}`);

interface FakeAdapters {
	readonly calls: string[];
}

const manifestCase = (id: string, adapters: ConformanceManifest["cases"][number]["adapters"]) => ({
	id,
	impl: "packages/agent/test/conformance/run-suite.test.ts",
	impl_hash: "f".repeat(64),
	intro: "#1",
	adapters,
	expected: "an expected outcome",
});

const manifest: ConformanceManifest = {
	suite_hash: "0".repeat(64),
	cases: [
		manifestCase("STORE-01", ["store"]),
		manifestCase("STORE-02", ["store"]),
		manifestCase("STORE-03", ["store"]),
		manifestCase("WAKE-01", ["store", "wake"]),
	],
};

const storeOnlyHost = (): ConformanceHost<FakeAdapters> => ({
	name: "fake",
	provides: ["store"],
	adapters: { calls: [] },
});

const implementations = new Map<string, CaseImplementation<FakeAdapters>>([
	["STORE-01", async (adapters) => void adapters.calls.push("STORE-01")],
	[
		"STORE-02",
		async () => {
			throw new Error("commit lost");
		},
	],
	["WAKE-01", async (adapters) => void adapters.calls.push("WAKE-01")],
]);

describe("runSuite", () => {
	it("reports pass, fail, a missing implementation and a missing adapter, in manifest order, never skipping", async () => {
		const host = storeOnlyHost();
		const report = await runSuite(manifest, host, implementations);

		expect(report).toEqual({
			host: "fake",
			suite_hash: manifest.suite_hash,
			results: [
				{ id: "STORE-01", status: "pass" },
				{ id: "STORE-02", status: "fail", error: "commit lost" },
				{ id: "STORE-03", status: "fail", error: "no implementation is registered for this case" },
				{ id: "WAKE-01", status: "fail", error: "the host does not provide adapter: wake" },
			],
		});
		expect(host.adapters.calls).toEqual(["STORE-01"]);
	});

	it("runs a case whose adapters the host provides", async () => {
		const host: ConformanceHost<FakeAdapters> = {
			name: "fake",
			provides: ["store", "wake"],
			adapters: { calls: [] },
		};
		const report = await runSuite({ ...manifest, cases: manifest.cases.slice(3) }, host, implementations);

		expect(report.results).toEqual([{ id: "WAKE-01", status: "pass" }]);
		expect(host.adapters.calls).toEqual(["WAKE-01"]);
	});
});

describe("findImplementationGaps", () => {
	it("names registered cases without an implementation and implementations without a registered case", () => {
		const extra = new Map(implementations).set("TRANSPORT-01", async () => {});
		expect(findImplementationGaps(manifest.cases, extra)).toEqual({
			unimplemented: ["STORE-03"],
			unregistered: ["TRANSPORT-01"],
		});
	});
});

describe("the ./conformance export", () => {
	it("is declared in package.json and re-exports the registry, manifest, suite hash and runner", async () => {
		const pkg: { exports: Record<string, unknown> } = JSON.parse(
			await readFile(`${PACKAGE_ROOT}package.json`, "utf8"),
		);

		expect(pkg.exports["./conformance"]).toEqual({
			types: "./dist/conformance/index.d.ts",
			import: "./dist/conformance/index.js",
		});
		expect(Object.keys(conformanceExport).sort()).toEqual([
			"ADAPTER_KINDS",
			"BATCH_CASES",
			"BatchManifestConflictError",
			"CANCEL_CASES",
			"CONFORMANCE_REGISTRY",
			"CONSENT_CASES",
			"DIALOG_CASES",
			"DIALOG_DECLARATIONS",
			"DurableStoreError",
			"EPOCH_CASES",
			"FAULT_HAND_CASES",
			"FAULT_PROFILE_NAMES",
			"FAULT_TRANSPORT_CASES",
			"KILL_BATCH_CASES",
			"KILL_BATCH_DECLARATIONS",
			"KILL_EPOCH_CASES",
			"KILL_EPOCH_DECLARATIONS",
			"KILL_HAND_CASES",
			"KILL_HAND_DECLARATIONS",
			"KILL_HOOK_CASES",
			"KILL_HOOK_DECLARATIONS",
			"KILL_LEDGER_CASES",
			"KILL_LEDGER_DECLARATIONS",
			"KILL_NEST_CASES",
			"KILL_STORE_CASES",
			"KILL_STORE_DECLARATIONS",
			"KILL_WAKEX_CASES",
			"KILL_WAKE_CASES",
			"KILL_WAKE_DECLARATIONS",
			"LEDGER_CASES",
			"LIFECYCLE_CASES",
			"MULTI_CASES",
			"MULTI_EPOCH_CASES",
			"MULTI_HAND_CASES",
			"MULTI_HOST_CASES",
			"MULTI_LIFECYCLE_CASES",
			"MULTI_SEQ_CASES",
			"NEST_CASES",
			"SCOPE_CASES",
			"SEQ_CASES",
			"STORE_CASES",
			"SYNC_COMMIT_CASES",
			"SYNC_COMMIT_REGISTRY",
			"SessionStoreError",
			"TRANSPORT_CASES",
			"TransportClosedError",
			"WAKE_CASES",
			"WAKE_EXEC_CASES",
			"WAKE_RETENTION_MS",
			"buildManifest",
			"computeSuiteHash",
			"createBatchCoordinator",
			"createBunTimerHost",
			"createExecutionLedger",
			"createInProcessNetwork",
			"createManualTimers",
			"createNestedAdmission",
			"createReliableTransport",
			"createScopeLifecycle",
			"createSequentialCoordinator",
			"createWakeHost",
			"createWakeInbox",
			"createWakeOutbox",
			"decodeReferencePacket",
			"findImplementationGaps",
			"findMappingProblems",
			"interruptedReplayText",
			"localEndpoint",
			"openSessionStore",
			"openSyncSessionStore",
			"referenceBatchExecutor",
			"runSuite",
			"sha256Hex",
			"storeAlarmPersistence",
		]);
	});
});

type HostFactory = () => Promise<ConformanceHost<BunSqliteHostAdapters>>;

// Host adapters register here as they land; a named host that is not registered fails instead of skipping.
// Documented lazy boundary: a host module loads only when CONFORMANCE_HOST names it, because the bun-sqlite host
// imports bun:sqlite, which does not exist in the Node runs of this file.
const HOSTS: Readonly<Record<string, HostFactory>> = {
	"bun-sqlite": async () => (await import("./hosts/bun-sqlite.ts")).createBunSqliteHost(),
};
const HOST_IMPLEMENTATIONS = new Map<string, CaseImplementation<BunSqliteHostAdapters>>([
	...LEDGER_CASES,
	...KILL_LEDGER_CASES,
	...BATCH_CASES,
	...KILL_BATCH_CASES,
	...SEQ_CASES,
	...CONSENT_CASES,
	...NEST_CASES,
	...CANCEL_CASES,
	...KILL_NEST_CASES,
	...WAKE_EXEC_CASES,
	...KILL_WAKEX_CASES,
	...LIFECYCLE_CASES,
	...SCOPE_CASES,
	...MULTI_LIFECYCLE_CASES,
	...MULTI_SEQ_CASES,
	...STORE_CASES,
	...KILL_STORE_CASES,
	...WAKE_CASES,
	...KILL_WAKE_CASES,
	...MULTI_HOST_CASES,
	...TRANSPORT_CASES,
	...MULTI_CASES,
	...FAULT_TRANSPORT_CASES,
	...KILL_HAND_CASES,
	...KILL_HOOK_CASES,
	...MULTI_HAND_CASES,
	...FAULT_HAND_CASES,
	...EPOCH_CASES,
	...MULTI_EPOCH_CASES,
	...KILL_EPOCH_CASES,
]);

function resolveHost(name: string, hosts: Readonly<Record<string, HostFactory>>): HostFactory {
	const factory = hosts[name];
	if (factory === undefined) {
		const known = Object.keys(hosts);
		throw new Error(
			`unknown conformance host "${name}"; registered hosts: ${known.length > 0 ? known.join(", ") : "(none)"}`,
		);
	}
	return factory;
}

describe("the CONFORMANCE_HOST host run", () => {
	it("fails for a host name with no registered adapter", () => {
		expect(() => resolveHost("no-such-host", HOSTS)).toThrow(
			'unknown conformance host "no-such-host"; registered hosts: bun-sqlite',
		);
	});

	const hostName = process.env.CONFORMANCE_HOST;
	if (hostName !== undefined) {
		it(`runs every registered case on ${hostName} and writes the report`, async () => {
			const host = await resolveHost(hostName, HOSTS)();
			const suite = await buildManifest(CONFORMANCE_REGISTRY, readRepoFile);
			const report = await runSuite(suite, host, HOST_IMPLEMENTATIONS);

			const manifestPath = process.env.CONFORMANCE_MANIFEST;
			if (manifestPath !== undefined) await writeFile(manifestPath, `${JSON.stringify(suite, null, "\t")}\n`);
			const reportPath = process.env.CONFORMANCE_REPORT;
			if (reportPath !== undefined) await writeFile(reportPath, `${JSON.stringify(report, null, "\t")}\n`);
			expect(report.results.filter((result) => result.status !== "pass")).toEqual([]);
		});
	}
});
