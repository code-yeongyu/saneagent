/**
 * `retire_session` (oh-my-openagent#15268): retires a session this host holds only as a FILE, by its durable id, without
 * opening it. A controller on another device closes a thread nothing runs; before this verb the only way to mark it was
 * to open the session there (loading its extensions) just to close it with `retire: true`. A loaded session is refused
 * `session_live`, so the caller closes it through the live close instead; the verb has the authority of `close_session`.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readSessionRetirement } from "../../src/core/session-retirement.ts";
import { getDefaultSessionDir } from "../../src/core/session-manager.ts";
import type { RpcCommand } from "../../src/modes/rpc/rpc-types.ts";
import { type DelegatedHost, declare, startHost } from "./rpc-delegated-host-support.ts";
import { opened } from "./rpc-inprocess-host-metrics.ts";
import { createInProcessRig } from "./rpc-inprocess-host-support.ts";
import { devices } from "./rpc-move-session-support.ts";

type Rig = ReturnType<typeof createInProcessRig>;

const ID = "0197f6e4-4cf9-7f44-a2d8-f8f7f49ee9e5";
const OTHER_ID = "0197f6e4-4cf9-7f44-a2d8-f8f7f49ee9d7";

function writeSessionFile(dir: string, id: string): string {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `2026-11-29T00-00-00-000Z_${id}.jsonl`);
	writeFileSync(
		file,
		`${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-11-29T00:00:00.000Z", cwd: dir })}\n`,
	);
	return file;
}

async function send(rig: Rig, record: Record<string, unknown>): Promise<Record<string, unknown>> {
	const response = await rig.router.handle({ id: "rs", ...record } as RpcCommand);
	await rig.settle();
	if (response === undefined) throw new Error(`${String(record.type)} answered nothing`);
	return { ...response };
}

describe("retire_session retires a file-only session by its durable id (oh-my-openagent#15268)", () => {
	it("#given a session this host holds only as a file #when retire_session names it #then it is retired without being opened, a repeat answers the first record, and only an explicit reopen opens it", async () => {
		const fixture = await devices();
		await using host = createInProcessRig(fixture.agentA);
		const file = writeSessionFile(getDefaultSessionDir(fixture.repoA, fixture.agentA), ID);
		const before = readFileSync(file, "utf8");

		const first = await send(host, { type: "retire_session", durableSessionId: ID });

		const retirement = await readSessionRetirement(fixture.agentA, ID);
		expect(retirement).toMatchObject({ reason: "requested" });
		expect(first).toEqual({
			id: "rs",
			type: "response",
			command: "retire_session",
			success: true,
			data: { retirement, alreadyRetired: false },
		});
		expect(await host.list()).toEqual([]);
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(await send(host, { type: "retire_session", durableSessionId: ID })).toMatchObject({
			success: true,
			data: { retirement, alreadyRetired: true },
		});
		expect(await send(host, { type: "find_session", durableSessionId: ID })).toMatchObject({
			data: { found: { open: false, retirement } },
		});
		expect(await send(host, { type: "open_session", sessionPath: file, cwd: fixture.repoA })).toMatchObject({
			errorCode: "session_retired",
		});
	});

	it("#given a session this host has open #then retire_session refuses session_live and records nothing", async () => {
		const fixture = await devices();
		await using host = createInProcessRig(fixture.agentA);
		const session = opened(
			await host.open("conn-a", {
				cwd: fixture.repoA,
				sessionPath: fixture.sessionPath,
				retain_on_disconnect: true,
			}),
			0,
		);

		const answer = await send(host, { type: "retire_session", durableSessionId: session.state.sessionId });

		expect(answer).toMatchObject({ success: false, errorCode: "session_live" });
		expect(await readSessionRetirement(fixture.agentA, session.state.sessionId)).toBeUndefined();
	});

	it("#given no session file carries the id #then retire_session refuses session_not_found and records nothing", async () => {
		const fixture = await devices();
		await using host = createInProcessRig(fixture.agentA);

		expect(await send(host, { type: "retire_session", durableSessionId: OTHER_ID })).toMatchObject({
			success: false,
			errorCode: "session_not_found",
		});
		expect(await send(host, { type: "retire_session", durableSessionId: "" })).toMatchObject({
			success: false,
			errorCode: "invalid_argument",
		});
		expect(await readSessionRetirement(fixture.agentA, OTHER_ID)).toBeUndefined();
	});
});

// The delegated host is real (a spawned host process), so it starts once in a hook, as the sibling delegated suites
// do, instead of inside the test under a raised test timeout (senpi#7702).
describe("retire_session over a delegated connection (oh-my-openagent#15268)", () => {
	let host: DelegatedHost;
	beforeAll(async () => {
		host = await startHost();
	});
	afterAll(async () => {
		await host.dispose();
	});

	it("#given a delegated connection without the thread class #then retire_session is refused before it runs; with thread it retires", async () => {
		writeSessionFile(join(host.scratch, "agent", "sessions", "--work--"), ID);
		const viewer = await host.proven();
		const controller = await host.proven();
		expect(await declare(viewer, ["observe", "drive", "answer"])).toMatchObject({ success: true });
		expect(await declare(controller, ["thread"])).toMatchObject({ success: true });

		const refused = await viewer.send({ type: "retire_session", durableSessionId: ID });
		expect(refused).toMatchObject({ success: false, errorData: { class: "thread" } });
		expect(await readSessionRetirement(join(host.scratch, "agent"), ID)).toBeUndefined();

		expect(await controller.send({ type: "retire_session", durableSessionId: ID })).toMatchObject({
			success: true,
			data: { retirement: { reason: "requested" }, alreadyRetired: false },
		});
	});
});
