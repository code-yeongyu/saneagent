/**
 * The lifecycle supervisor's own memory, measured on a REAL Bun supervisor the way an omo task shard
 * runs one: its phys_footprint after the host answered and the supervisor settled (the resident cost,
 * read from the kernel counter, so a loaded machine slows the run but does not move the number).
 */
import { afterEach, describe, expect, it } from "vitest";
import { bunFootprintBytes, bunHost } from "./helpers/rpc-bun-host.ts";
import { endpointScratch, sweepEndpointScratches } from "./helpers/rpc-host-endpoint-scratch.ts";

const MEGABYTE = 1024 * 1024;
/**
 * proc-perf-fix item 3 (todo 12) set 18 MiB over a 13.2-14.7 MiB base. senpi#3755 re-measured main (f5dc15c832, Bun
 * 1.4.4): single samples 16.2-18.3 MiB (median 17.4, 25 runs) on hosted macos-latest and up to 20.3 MiB on a loaded
 * developer Mac. The growth since the base came from the supervisor's own features, each budgeted in
 * supervisor-import-graph.test.ts (the graph went from 46 to 98 modules: the sealed hop, public-endpoint auth,
 * private-fd forwarding, bounded startup, child identity and health), plus the drain-request directory watch
 * (senpi#3747, ~1 MiB of it on macOS). The ceiling keeps ~10% over the highest reading (20.3 MiB) and still fails
 * any return of the CLI-parser/provider-catalog edge, which cost tens of MiB.
 */
const SUPERVISOR_FOOTPRINT_CEILING_MB = 22;
/**
 * The footprint is flat from half a second after ready on (senpi#3755: 0.5 s to 15 s within 0.1 MiB), so the
 * measurement point is past start-up allocations, not a synchronization.
 */
const SETTLE_AFTER_READY_MS = 2_000;
/**
 * One supervisor's settled footprint varies by up to ~2 MiB from run to run on the same commit (senpi#3755),
 * while a regression moves every supervisor. The least of several separate supervisors is the stable reading.
 */
const SUPERVISOR_SAMPLES = 3;

afterEach(sweepEndpointScratches, 180_000);

describe.skipIf(process.platform !== "darwin")("RPC host supervisor footprint", () => {
	it(`stays at or under ${SUPERVISOR_FOOTPRINT_CEILING_MB} MiB phys_footprint on Bun`, async () => {
		const samples: number[] = [];
		for (let sample = 0; sample < SUPERVISOR_SAMPLES; sample++) {
			const qa = endpointScratch("sfp");
			const supervisor = await bunHost(qa, qa.legacy);
			// The measurement point, not a synchronization: the settled cost after start-up allocations.
			await new Promise((resolveSettled) => setTimeout(resolveSettled, SETTLE_AFTER_READY_MS));
			const bytes = await bunFootprintBytes(supervisor);
			if (bytes === undefined) throw new Error(`supervisor ${supervisor} footprint unreadable`);
			samples.push(bytes / MEGABYTE);
		}
		const footprintMb = Math.min(...samples);
		console.info(
			`supervisor phys_footprint: ${footprintMb.toFixed(1)} MiB (least of ${samples.map((mb) => mb.toFixed(1)).join(", ")})`,
		);
		expect(footprintMb).toBeLessThanOrEqual(SUPERVISOR_FOOTPRINT_CEILING_MB);
	}, 180_000);
});
