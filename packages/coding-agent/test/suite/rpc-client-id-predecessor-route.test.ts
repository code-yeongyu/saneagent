// senpi#6443 review: a sessionless `set_client_info { client_id }` was kept only on this host. A session that a draining
// predecessor still runs is opened over a connection of the successor's own, and that connection declared capabilities
// and remote origin upstream but never the client's name, so the predecessor counted two connections of one named
// client as two clients and refused their unload/release as `attached`.
import { afterEach, expect, it, vi } from "vitest";
import {
	answer,
	type Cleanups,
	fakePredecessor,
	successorWithPredecessorClaim,
	type WireRecord,
} from "./rpc-predecessor-route-support.ts";

const cleanups: Cleanups = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it.skipIf(process.platform === "win32")(
	"the connection a route opens upstream declares the client's accepted name, and a later name reaches it too",
	async () => {
		const host = await successorWithPredecessorClaim(cleanups);
		await host.predecessorHolds();
		const declarations: WireRecord[] = [];
		await fakePredecessor(cleanups, host, {
			list_sessions: (stream, request) => answer(stream, request, { sessions: [] }),
			set_client_info: (stream, request) => {
				declarations.push(request);
				answer(stream, request, {});
			},
			open_session: (stream, request) => answer(stream, request, { sessionId: "upstream-1" }),
		});

		expect(await host.send({ type: "set_client_info", id: "name", width: 80, client_id: "one-client" })).toMatchObject(
			{ success: true },
		);
		const opened = await host.send({ type: "open_session", id: "routed", sessionPath: host.heldPath });

		expect(opened, JSON.stringify(opened)).toMatchObject({ success: true });
		expect(declarations).toEqual([expect.objectContaining({ client_id: "one-client" })]);

		// A later accepted sessionless declaration goes to every upstream copy the way the socket host sends it.
		await host.router.configureRoutes("client", { type: "set_client_info", width: 80, client_id: "renamed" });

		expect(declarations.map((declaration) => declaration.client_id)).toEqual(["one-client", "renamed"]);
	},
);
