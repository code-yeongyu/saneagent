// DK2a engine half (R4): a headless engine lists the hands it can reach and records, per session, which one runs that
// session's tools. A chosen hand that cannot run them makes the calls fail; they never fall back to this process.
import { Agent, type ToolHost } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/index.ts";
import type { SessionEntry } from "../../src/core/session-manager.ts";
import {
	createHandSelection,
	HAND_SELECTION_ENTRY,
	type HandDirectory,
	type HandRow,
} from "../../src/modes/headless/hand-selection.ts";
import { cleanupHands, handDirs, openLink, startHand, toolCall } from "../hand/remote-hand-fixture.ts";
import type { CreateAgentSessionRuntimeFactory } from "../../src/core/agent-session-runtime.ts";
import { type HeadlessHostOptions, headlessHostOptions } from "../../src/modes/headless/headless-host.ts";
import { answerSelectHand } from "../../src/modes/rpc/hand-selection-commands.ts";
import { RpcSessionRegistryError } from "../../src/modes/rpc/session-registry.ts";
import { noOpUIContext } from "../../src/core/extensions/runner.ts";
import { type HostRig, startHostRig } from "./headless-host-support.ts";

/** A fake `SessionManager.entries()` over a list the test may still append to. */
function entriesOf(list: readonly SessionEntry[]): () => AsyncIterableIterator<SessionEntry> {
	return async function* () {
		yield* list;
	};
}

const rigs: HostRig[] = [];
afterEach(async () => {
	for (const rig of rigs.splice(0)) await rig.dispose();
	await cleanupHands();
});

const ranOnHand: string[] = [];
function handTools(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "probe",
		label: "Probe",
		description: "Reports where it ran.",
		parameters: Type.Object({ value: Type.Number() }),
		async execute(toolCallId, params) {
			ranOnHand.push(toolCallId);
			return { content: [{ type: "text", text: `hand ${params.value}` }], details: {} };
		},
	});
}

const ROW: HandRow = { device: "dev-b", label: "Studio", platform: "linux", reachable: true };

let links = 0;
let lastTransport: { send(lane: string, payload: Uint8Array): Promise<void> } | undefined;
async function handDirectory(rows: readonly HandRow[]): Promise<HandDirectory> {
	const dirs = await handDirs("select-hand");
	links = 0;
	// One link per call, as the directory contract requires: each session owns the transport it was given.
	return {
		list: () => rows,
		link: () => {
			links += 1;
			const link = openLink();
			startHand(link, dirs, [handTools]);
			lastTransport = link.brain;
			return { transport: link.brain, placement: "split-local" };
		},
	};
}

async function rigWith(hands: HandDirectory | undefined): Promise<HostRig> {
	const rig = await startHostRig("headless", {}, hands === undefined ? {} : { hands });
	rigs.push(rig);
	rig.connect("a");
	return rig;
}

async function call(rig: HostRig, command: Record<string, unknown>) {
	const id = `cmd-${crypto.randomUUID()}`;
	await rig.send("a", { ...command, id });
	return rig.response(id);
}

async function runProbe(host: ToolHost | undefined, root: string): Promise<readonly string[]> {
	if (host === undefined) throw new Error("the session has no ToolHost: its tools run in this process");
	const { messages } = await host.execute(
		{
			scope: { id: `scope-${crypto.randomUUID()}`, root },
			calls: [toolCall("c1", "probe", { value: 7 })],
			mode: "parallel",
		},
		{ emit: () => {} },
	);
	return messages.map((message) => message.content.map((part) => (part.type === "text" ? part.text : "")).join(""));
}

describe("hand selection on a headless engine (DK2a engine half, R4)", () => {
	it("advertises hand_selection only with a hand directory; without one the commands are refused", async () => {
		const plain = await rigWith(undefined);
		const info = await call(plain, { type: "get_protocol_info" });
		expect(Reflect.get(Object(info.data), "capabilities")).not.toContain("hand_selection");
		expect(await call(plain, { type: "list_hands" })).toMatchObject({
			success: false,
			error: "hand_selection_unsupported",
		});

		const withHands = await rigWith(await handDirectory([ROW]));
		const advertised = await call(withHands, { type: "get_protocol_info" });
		expect(Reflect.get(Object(advertised.data), "capabilities")).toContain("hand_selection");
	});

	it("lists only each hand's device, label, platform and reachability, and a fresh session's choice as local", async () => {
		// list_hands is exempt from the attach gate, so a directory row's link details never reach its answer.
		const linkDetails = { address: "10.0.0.7:7420", secret: "decoy" };
		const rows = [
			{ ...ROW, ...linkDetails },
			{ ...ROW, ...linkDetails, device: "dev-c", reachable: false },
		];
		const rig = await rigWith(await handDirectory(rows));
		const sessionId = await rig.openSession("a", await rig.newSessionFile());

		const listed = await call(rig, { type: "list_hands", sessionId });
		expect(listed).toMatchObject({ success: true });
		expect(listed.data).toEqual({
			hands: [ROW, { ...ROW, device: "dev-c", reachable: false }],
			selected: null,
		});
	});

	it("runs a session's tool calls on the chosen hand, records the choice, and returns to local on null", async () => {
		ranOnHand.length = 0;
		const rig = await rigWith(await handDirectory([ROW]));
		const sessionId = await rig.openSession("a", await rig.newSessionFile());
		const session = rig.sessions[0];
		if (session === undefined) throw new Error("no session runtime");
		const fused = session.agent.toolHost;

		expect(await call(rig, { type: "select_hand", sessionId, device: "dev-b" })).toMatchObject({
			success: true,
			data: { sessionId, selected: "dev-b" },
		});
		expect(await runProbe(session.agent.toolHost, rig.root)).toEqual(["hand 7"]);
		expect(ranOnHand).toEqual(["c1"]);
		expect(await call(rig, { type: "list_hands", sessionId })).toMatchObject({ data: { selected: "dev-b" } });
		const recorded = (await session.sessionManager.getEntries())
			.filter((entry) => entry.type === "custom" && entry.customType === HAND_SELECTION_ENTRY)
			.map((entry) => (entry.type === "custom" ? entry.data : undefined));
		expect(recorded).toEqual([{ device: "dev-b" }]);

		expect(await call(rig, { type: "select_hand", sessionId, device: null })).toMatchObject({
			success: true,
			data: { selected: null },
		});
		expect(session.agent.toolHost).toBe(fused);
	});

	it("refuses a hand that is not listed or not reachable, naming it, and changes nothing", async () => {
		const rig = await rigWith(await handDirectory([{ ...ROW, reachable: false }]));
		const sessionId = await rig.openSession("a", await rig.newSessionFile());
		const session = rig.sessions[0];
		const fused = session?.agent.toolHost;

		expect(await call(rig, { type: "select_hand", sessionId, device: "dev-x" })).toMatchObject({
			success: false,
			error: "hand_not_listed",
			errorData: { device: "dev-x" },
		});
		expect(await call(rig, { type: "select_hand", sessionId, device: "dev-b" })).toMatchObject({
			success: false,
			error: "hand_unreachable",
			errorData: { device: "dev-b" },
		});
		expect(session?.agent.toolHost).toBe(fused);
		expect(await call(rig, { type: "list_hands", sessionId })).toMatchObject({ data: { selected: null } });
	});

	it("refuses a choice for a session that is already closing, and opens no link", () => {
		// The close window is what peek cannot see: the registry keeps a closing entry (and its runtime) until
		// teardown deletes it, so a select answered from peek installed a hand link on a session nothing was
		// left to close (senpi#5949 review MEDIUM). Every other session command asks the command gate.
		const closing = {
			agent: { toolHost: undefined, subscribe: () => () => {} },
			isStreaming: false,
			promptSurface: "terminal" as const,
			rendersHtmlInline: false,
			extensionRunner: { getUIContext: () => noOpUIContext },
			sessionManager: {
				entries: entriesOf([]),
				appendCustomEntry: () => "unused",
			},
			sessionId: "s-closing",
		};
		const registry = {
			peek: () => ({ runtime: { session: closing } }),
			getForCommand: () => {
				throw new RpcSessionRegistryError("session_closing");
			},
		};
		// linkTo swallows a throwing link, so the refusal alone cannot show that no link was opened: count the calls.
		let linkCalls = 0;
		const selection = createHandSelection({
			list: () => [ROW],
			link: () => {
				linkCalls += 1;
				throw new Error("a closing session is never linked");
			},
		});

		const answer = answerSelectHand(
			{ registry, defaults: { handSelection: selection } },
			{ id: "cmd-closing", type: "select_hand", sessionId: "s-closing", device: "dev-b" },
		);

		expect(answer).toMatchObject({ success: false, error: "session_closing" });
		expect(selection.selected("s-closing")).toBeNull();
		expect(linkCalls).toBe(0);
	});

	it("refuses select_hand during the host's real close of that session, and opens no link", async () => {
		// A real close, not a fake registry: it is held at its session_shutdown handlers (a long close grace keeps the
		// host from cutting that wait short) while the select arrives. Through the router the closing client is refused
		// at the attachment gate, before the registry's session_closing branch that the test above pins.
		const rig = await startHostRig(
			"headless",
			{ closeGraceMs: 60_000 },
			{ hands: await handDirectory([ROW]) },
			{
				holdShutdown: true,
			},
		);
		rigs.push(rig);
		rig.connect("a");
		const sessionId = await rig.openSession("a", await rig.newSessionFile());

		const closing = rig.send("a", { type: "close_session", id: "close", sessionId, retire: true });
		await rig.shutdownStarted;
		expect(rig.core.peekSession(sessionId)?.state).toBe("closing");

		expect(await call(rig, { type: "select_hand", sessionId, device: "dev-b" })).toMatchObject({
			success: false,
			error: "session_not_attached",
		});
		expect(links).toBe(0);

		rig.releaseShutdown();
		await closing;
		expect(await rig.response("close")).toMatchObject({ success: true });
		expect(rig.core.peekSession(sessionId)).toBeUndefined();
	});

	it("closes the transport a link handed out when the remote host cannot be built on it", () => {
		let closed = 0;
		const transport = {
			send: async () => {},
			onFrame: () => {
				throw new Error("this transport takes no receiver");
			},
			inFlight: () => 0,
			close: () => {
				closed += 1;
			},
		};
		const selection = createHandSelection({
			list: () => [ROW],
			link: () => ({ transport, placement: "split-local" }),
		});
		const session = {
			agent: { toolHost: undefined, subscribe: () => () => {} },
			isStreaming: false,
			promptSurface: "terminal" as const,
			rendersHtmlInline: false,
			extensionRunner: { getUIContext: () => noOpUIContext },
			sessionManager: { entries: entriesOf([]), appendCustomEntry: () => "unused" },
			sessionId: "s-unbuildable",
		};

		expect(selection.select("s-unbuildable", session, "dev-b")).toEqual({ ok: false, refusal: "hand_unreachable" });
		expect(closed).toBe(1);
		expect(selection.selected("s-unbuildable")).toBeNull();
	});

	it("a recorded hand that is gone when the session reopens fails its calls; nothing runs in this process", async () => {
		ranOnHand.length = 0;
		const entries: SessionEntry[] = [
			{
				type: "custom",
				id: "e1",
				parentId: null,
				timestamp: new Date(0).toISOString(),
				customType: HAND_SELECTION_ENTRY,
				data: { device: "dev-b" },
			},
		];
		const ranLocally: string[] = [];
		const agent = new Agent({
			streamFn: () => {
				throw new Error("no model turn runs in this case");
			},
			initialState: {
				tools: [
					{
						name: "probe",
						label: "probe",
						description: "local probe",
						parameters: Type.Object({ value: Type.Number() }),
						execute: async (toolCallId) => {
							ranLocally.push(toolCallId);
							return { content: [{ type: "text", text: "local" }], details: {} };
						},
					},
				],
			},
		});
		const selection = createHandSelection({
			list: () => [],
			link: () => {
				throw new Error("an unlisted hand is never linked");
			},
		});

		await selection.restore("durable-1", {
			agent,
			isStreaming: false,
			promptSurface: "terminal" as const,
			rendersHtmlInline: false,
			extensionRunner: { getUIContext: () => noOpUIContext },
			sessionManager: {
				entries: entriesOf(entries),
				appendCustomEntry: () => "unused",
			},
		});

		expect(selection.selected("durable-1")).toBe("dev-b");
		const texts = await runProbe(agent.toolHost, "/");
		expect(texts).toHaveLength(1);
		expect(texts[0]).toContain("unreachable");
		expect(ranLocally).toEqual([]);
		expect(ranOnHand).toEqual([]);
	});

	it("choosing the same hand again keeps the session's calls running on it", async () => {
		ranOnHand.length = 0;
		const rig = await rigWith(await handDirectory([ROW]));
		const sessionId = await rig.openSession("a", await rig.newSessionFile());
		const session = rig.sessions[0];
		if (session === undefined) throw new Error("no session runtime");

		await call(rig, { type: "select_hand", sessionId, device: "dev-b" });
		await call(rig, { type: "select_hand", sessionId, device: "dev-b" });

		expect(links).toBe(1);
		expect(await runProbe(session.agent.toolHost, rig.root)).toEqual(["hand 7"]);
	});

	it("one session leaving a hand never cuts another session off it", async () => {
		const rig = await rigWith(await handDirectory([ROW]));
		const first = await rig.openSession("a", await rig.newSessionFile());
		const second = await rig.openSession("a", await rig.newSessionFile());
		const other = rig.sessions[1];
		if (other === undefined) throw new Error("no second session runtime");

		await call(rig, { type: "select_hand", sessionId: first, device: "dev-b" });
		await call(rig, { type: "select_hand", sessionId: second, device: "dev-b" });
		await call(rig, { type: "select_hand", sessionId: first, device: null });

		expect(await runProbe(other.agent.toolHost, rig.root)).toEqual(["hand 7"]);
	});

	it("every host the selection installs goes through the gate, and null gives back the session's own host", async () => {
		const own: ToolHost = { execute: async () => ({ messages: [], terminate: false }) };
		const gated: ToolHost[] = [];
		const selection = createHandSelection(await handDirectory([ROW]), {
			gate: (_id, host) => {
				const wrapped: ToolHost = { execute: (batch, options) => host.execute(batch, options) };
				gated.push(wrapped);
				return wrapped;
			},
		});
		const session = {
			agent: { toolHost: own as ToolHost | undefined, subscribe: () => () => {} },
			isStreaming: false,
			promptSurface: "terminal" as const,
			rendersHtmlInline: false,
			extensionRunner: { getUIContext: () => noOpUIContext },
			sessionManager: { entries: entriesOf([]), appendCustomEntry: () => "e" },
		};
		await selection.restore("s1", session);

		expect(selection.select("s1", session, "dev-b")).toEqual({ ok: true });
		expect(session.agent.toolHost).toBe(gated[0]);
		expect(selection.select("s1", session, null)).toEqual({ ok: true });
		expect(session.agent.toolHost).toBe(own);
	});

	it("a session reopened after it ended starts from its new host; nothing of the closed runtime comes back", async () => {
		const selection = createHandSelection(await handDirectory([ROW]));
		const entries: SessionEntry[] = [];
		const manager = {
			entries: entriesOf(entries),
			appendCustomEntry: (customType: string, data?: unknown) => {
				entries.push({
					type: "custom",
					id: `e${entries.length}`,
					parentId: null,
					timestamp: "0",
					customType,
					data,
				});
				return "e";
			},
		};
		const oldHost: ToolHost = { execute: async () => ({ messages: [], terminate: false }) };
		const newHost: ToolHost = { execute: async () => ({ messages: [], terminate: false }) };
		const before = {
			agent: { toolHost: oldHost as ToolHost | undefined, subscribe: () => () => {} },
			isStreaming: false,
			promptSurface: "terminal" as const,
			rendersHtmlInline: false,
			extensionRunner: { getUIContext: () => noOpUIContext },
			sessionManager: manager,
		};
		await selection.restore("s1", before);
		selection.select("s1", before, "dev-b");
		selection.release("s1");

		const after = {
			agent: { toolHost: newHost as ToolHost | undefined, subscribe: () => () => {} },
			isStreaming: false,
			promptSurface: "terminal" as const,
			rendersHtmlInline: false,
			extensionRunner: { getUIContext: () => noOpUIContext },
			sessionManager: manager,
		};
		await selection.restore("s1", after);
		selection.select("s1", after, null);

		expect(after.agent.toolHost).toBe(newHost);
	});

	it("a recorded hand whose link fails at reopen fails its calls; the session still opens", async () => {
		const ranLocally: string[] = [];
		const selection = createHandSelection({
			list: () => [ROW],
			link: () => {
				throw new Error("carrier refused");
			},
		});
		const agent = new Agent({
			streamFn: () => {
				throw new Error("no model turn runs in this case");
			},
			initialState: {
				tools: [
					{
						name: "probe",
						label: "probe",
						description: "local probe",
						parameters: Type.Object({ value: Type.Number() }),
						execute: async (toolCallId) => {
							ranLocally.push(toolCallId);
							return { content: [{ type: "text", text: "local" }], details: {} };
						},
					},
				],
			},
		});
		const entries: SessionEntry[] = [
			{
				type: "custom",
				id: "e1",
				parentId: null,
				timestamp: "0",
				customType: HAND_SELECTION_ENTRY,
				data: { device: "dev-b" },
			},
		];

		await expect(
			selection.restore("s1", {
				agent,
				isStreaming: false,
				promptSurface: "terminal" as const,
				rendersHtmlInline: false,
				extensionRunner: { getUIContext: () => noOpUIContext },
				sessionManager: {
					entries: entriesOf(entries),
					appendCustomEntry: () => "e",
				},
			}),
		).resolves.toBeUndefined();
		const texts = await runProbe(agent.toolHost, "/");
		expect(texts[0]).toContain("unreachable");
		expect(ranLocally).toEqual([]);
	});

	it("a session that ends with a hand chosen closes its link to that hand", async () => {
		const directory = await handDirectory([ROW]);
		const disposed: string[] = [];
		const entries: SessionEntry[] = [];
		const session = {
			sessionId: "s-ending",
			agent: { toolHost: undefined as ToolHost | undefined, subscribe: () => () => {} },
			isStreaming: false,
			promptSurface: "terminal" as const,
			rendersHtmlInline: false,
			extensionRunner: { getUIContext: () => noOpUIContext },
			sessionManager: {
				entries: entriesOf(entries),
				appendCustomEntry: () => "e",
			},
			dispose: () => {
				disposed.push("s-ending");
			},
		};
		const options = headlessHostOptions({
			agentDir: "/agent",
			cwd: "/work",
			listen: "stdio://",
			hands: directory,
			createRuntime: (async () => ({ session })) as unknown as CreateAgentSessionRuntimeFactory,
		});
		await options.createRuntime({} as Parameters<CreateAgentSessionRuntimeFactory>[0]);
		const selection = options.handSelection;
		if (selection === undefined) throw new Error("no hand selection");
		selection.select("s-ending", session, "dev-b");
		const transport = lastTransport;
		if (transport === undefined) throw new Error("no link was made");

		session.dispose();

		expect(disposed).toEqual(["s-ending"]);
		expect(selection.selected("s-ending")).toBeNull();
		await expect(transport.send("probe", new Uint8Array([1]))).rejects.toThrow("transport closed");
	});

	it("a recorded hand that was gone at reopen is linked again when chosen after it returns", async () => {
		const rows: HandRow[] = [{ ...ROW, reachable: false }];
		const selection = createHandSelection(await handDirectory(rows));
		const entries: SessionEntry[] = [
			{
				type: "custom",
				id: "e1",
				parentId: null,
				timestamp: "0",
				customType: HAND_SELECTION_ENTRY,
				data: { device: "dev-b" },
			},
		];
		const session = {
			agent: { toolHost: undefined as ToolHost | undefined, subscribe: () => () => {} },
			isStreaming: false,
			promptSurface: "terminal" as const,
			rendersHtmlInline: false,
			extensionRunner: { getUIContext: () => noOpUIContext },
			sessionManager: {
				entries: entriesOf(entries),
				appendCustomEntry: () => "e",
			},
		};
		await selection.restore("s-back", session);
		expect(links).toBe(0);

		rows[0] = ROW;
		expect(selection.select("s-back", session, "dev-b")).toEqual({ ok: true });

		expect(links).toBe(1);
		expect(await runProbe(session.agent.toolHost, "/")).toEqual(["hand 7"]);
	});

	// senpi#6026 item 1: a hand gone at reopen came back; the session resumes on it without the user choosing it again.
	it("a recorded hand that was gone at reopen runs the next batch once it is reachable again, with no new choice", async () => {
		ranOnHand.length = 0;
		const rows: HandRow[] = [{ ...ROW, reachable: false }];
		const selection = createHandSelection(await handDirectory(rows));
		const entries: SessionEntry[] = [
			{
				type: "custom",
				id: "e1",
				parentId: null,
				timestamp: "0",
				customType: HAND_SELECTION_ENTRY,
				data: { device: "dev-b" },
			},
		];
		const session = {
			agent: { toolHost: undefined as ToolHost | undefined, subscribe: () => () => {} },
			isStreaming: false,
			promptSurface: "terminal" as const,
			rendersHtmlInline: false,
			extensionRunner: { getUIContext: () => noOpUIContext },
			sessionManager: { entries: entriesOf(entries), appendCustomEntry: () => "e" },
		};
		await selection.restore("s-returns", session);
		const [gone] = await runProbe(session.agent.toolHost, "/");
		expect(gone).toContain("unreachable");
		expect(links).toBe(0);

		rows[0] = ROW;
		expect(await runProbe(session.agent.toolHost, "/")).toEqual(["hand 7"]);
		expect(await runProbe(session.agent.toolHost, "/")).toEqual(["hand 7"]);
		expect([links, ranOnHand.length, selection.selected("s-returns")]).toEqual([1, 2, "dev-b"]);
		// The session is on its hand now: choosing it again opens no second link.
		expect(selection.select("s-returns", session, "dev-b")).toEqual({ ok: true });
		expect(links).toBe(1);
	});

	function recordedHandSession() {
		const entries: SessionEntry[] = [
			{
				type: "custom",
				id: "e1",
				parentId: null,
				timestamp: "0",
				customType: HAND_SELECTION_ENTRY,
				data: { device: "dev-b" },
			},
		];
		return {
			agent: { toolHost: undefined as ToolHost | undefined, subscribe: () => () => {} },
			isStreaming: false,
			promptSurface: "terminal" as const,
			rendersHtmlInline: false,
			extensionRunner: { getUIContext: () => noOpUIContext },
			sessionManager: { entries: entriesOf(entries), appendCustomEntry: () => "e" },
		};
	}

	// An extension can read ctx.deviceFiles before any tool batch runs; a returned hand serves it then too.
	it("links a returned hand when its device files are read before the next tool batch", async () => {
		const rows: HandRow[] = [{ ...ROW, reachable: false }];
		const selection = createHandSelection(await handDirectory(rows));
		const session = recordedHandSession();
		await selection.restore("s-files", session);
		const host = session.agent.toolHost;
		if (host?.deviceFiles === undefined) throw new Error("the restored hand host reads no device files");

		rows[0] = ROW;
		host.deviceFiles({ id: "scope-files", root: "/" });

		expect(links).toBe(1);
		expect(selection.selected("s-files")).toBe("dev-b");
		expect(await runProbe(session.agent.toolHost, "/")).toEqual(["hand 7"]);
		expect(links).toBe(1);
	});

	// A hand listed reachable at reopen can still fail to link (a carrier mid-reconnect); the next batch links it.
	it("relinks at the next batch when a hand listed reachable at reopen fails to link then", async () => {
		const base = await handDirectory([ROW]);
		let failNext = true;
		const directory: HandDirectory = {
			list: base.list,
			link: (device) => {
				if (failNext) {
					failNext = false;
					throw new Error("carrier reconnecting");
				}
				return base.link(device);
			},
		};
		const selection = createHandSelection(directory);
		const session = recordedHandSession();
		await selection.restore("s-transient", session);

		expect(await runProbe(session.agent.toolHost, "/")).toEqual(["hand 7"]);
		expect([links, selection.selected("s-transient")]).toEqual([1, "dev-b"]);
	});

	// senpi#6026 item 2: a worker session has no runtime session here, so list_hands/select_hand could only answer
	// unknown_session for it.
	it("refuses a hand directory on a host that runs the worker session runtime", async () => {
		const hands = await handDirectory([ROW]);
		const createRuntime: CreateAgentSessionRuntimeFactory = async () => {
			throw new Error("no session is opened in this case");
		};
		expect(() =>
			headlessHostOptions({
				agentDir: "/agent",
				cwd: "/work",
				createRuntime,
				workerConfiguration: {} as NonNullable<HeadlessHostOptions["workerConfiguration"]>,
				hands,
			}),
		).toThrow("hands are not supported with the worker session runtime");
	});

	it("a tool batch after a choice waits for presence to track the chosen hand before asking presence", async () => {
		const order: string[] = [];
		let releaseTrack = () => {};
		let opened = false;
		const presence = {
			placement: "split",
			track: async () => {
				if (!opened) {
					opened = true;
					return;
				}
				await new Promise<void>((resolve) => {
					releaseTrack = resolve;
				});
				order.push("tracked");
			},
			untrack: async () => {},
			machineOffline: async () => {},
			machineOnline: async () => {},
			view: () => ({}) as never,
			ready: async () => {
				order.push("ready");
			},
			subscribe: () => () => {},
		};
		const session = {
			sessionId: "s-gated",
			agent: { toolHost: undefined as ToolHost | undefined, subscribe: () => () => {} },
			isStreaming: false,
			promptSurface: "terminal" as const,
			rendersHtmlInline: false,
			extensionRunner: { getUIContext: () => noOpUIContext },
			sessionManager: {
				entries: entriesOf([]),
				appendCustomEntry: () => "e",
			},
			dispose: () => {},
			onDispose: () => () => {},
		};
		const options = headlessHostOptions({
			agentDir: "/agent",
			cwd: "/work",
			listen: "stdio://",
			hands: await handDirectory([ROW]),
			presence: { presence, handsOf: () => [] },
			createRuntime: (async () => ({ session })) as unknown as CreateAgentSessionRuntimeFactory,
		});
		await options.createRuntime({} as Parameters<CreateAgentSessionRuntimeFactory>[0]);
		options.handSelection?.select("s-gated", session, "dev-b");

		const probe = runProbe(session.agent.toolHost, "/");
		expect(order).toEqual([]);
		releaseTrack();

		expect(await probe).toEqual(["hand 7"]);
		expect(order).toEqual(["tracked", "ready"]);
	});

	it("a choice while a turn runs is refused: the turn keeps the host it started with", async () => {
		const selection = createHandSelection(await handDirectory([ROW]));
		const entries: SessionEntry[] = [];
		const own: ToolHost = { execute: async () => ({ messages: [], terminate: false }) };
		const session = {
			agent: { toolHost: own as ToolHost | undefined, subscribe: () => () => {} },
			isStreaming: true,
			promptSurface: "terminal" as const,
			rendersHtmlInline: false,
			extensionRunner: { getUIContext: () => noOpUIContext },
			sessionManager: {
				entries: entriesOf(entries),
				appendCustomEntry: () => "e",
			},
		};
		await selection.restore("s-busy", session);

		expect(selection.select("s-busy", session, "dev-b")).toEqual({ ok: false, refusal: "session_busy" });
		expect(session.agent.toolHost).toBe(own);
		expect(selection.selected("s-busy")).toBeNull();
		expect(links).toBe(0);
	});

	it("a choice whose link cannot be made is refused as unreachable and records nothing", async () => {
		const appended: unknown[] = [];
		const selection = createHandSelection({
			list: () => [ROW],
			link: () => {
				throw new Error("carrier refused");
			},
		});
		const own: ToolHost = { execute: async () => ({ messages: [], terminate: false }) };
		const session = {
			agent: { toolHost: own as ToolHost | undefined, subscribe: () => () => {} },
			isStreaming: false,
			promptSurface: "terminal" as const,
			rendersHtmlInline: false,
			extensionRunner: { getUIContext: () => noOpUIContext },
			sessionManager: {
				entries: entriesOf([]),
				appendCustomEntry: (_type: string, data?: unknown) => {
					appended.push(data);
					return "e";
				},
			},
		};
		await selection.restore("s-nolink", session);

		expect(selection.select("s-nolink", session, "dev-b")).toEqual({ ok: false, refusal: "hand_unreachable" });
		expect(appended).toEqual([]);
		expect(session.agent.toolHost).toBe(own);
		expect(selection.selected("s-nolink")).toBeNull();
	});
});

// omo#13057 review M1: a hand runs every call, and every nested call its tools make, on a runtime of its own that never
// receives the session's open_session.persona, so a persona session never runs on a hand.
describe("a persona session and hands (omo#13057)", () => {
	const recorded: SessionEntry[] = [
		{
			type: "custom",
			id: "e1",
			parentId: null,
			timestamp: new Date(0).toISOString(),
			customType: HAND_SELECTION_ENTRY,
			data: { device: "dev-b" },
		},
	];
	const sessionWith = (entries: SessionEntry[]) => {
		const own: ToolHost = { execute: async () => ({ messages: [], terminate: false }) };
		return {
			own,
			session: {
				agent: { toolHost: own as ToolHost | undefined, subscribe: () => () => {} },
				isStreaming: false,
				promptSurface: "terminal" as const,
				rendersHtmlInline: false,
				extensionRunner: { getUIContext: () => noOpUIContext },
				sessionManager: { entries: entriesOf(entries), appendCustomEntry: () => "e" },
			},
		};
	};

	it("select_hand on a persona session is refused, opens no link and keeps the session's own host", async () => {
		const selection = createHandSelection(await handDirectory([ROW]));
		const { own, session } = sessionWith([]);
		await selection.restore("p1", session, true);

		expect(selection.select("p1", session, "dev-b", true)).toEqual({
			ok: false,
			refusal: "persona_not_supported_on_hand",
		});
		expect(links).toBe(0);
		expect(session.agent.toolHost).toBe(own);
		expect(selection.select("p1", session, null, true)).toEqual({ ok: true });
	});

	it("the select_hand command reads the persona from the session's open profile", async () => {
		const selection = createHandSelection(await handDirectory([ROW]));
		const { session } = sessionWith([]);
		const host = {
			registry: {
				peek: () => undefined,
				getForCommand: () => ({
					runtime: { session: { ...session, sessionId: "p2" } },
					profile: { persona: { excludeTools: ["write"] } },
				}),
			},
			defaults: { handSelection: selection },
		};

		const answer = answerSelectHand(host, { id: "s", type: "select_hand", sessionId: "p2", device: "dev-b" });

		expect(answer).toMatchObject({ success: false, error: "persona_not_supported_on_hand" });
		expect(links).toBe(0);
	});

	it("a persona session reopened on a file that recorded a reachable hand never links it: its calls fail visibly", async () => {
		ranOnHand.length = 0;
		const selection = createHandSelection(await handDirectory([ROW]));
		const { own, session } = sessionWith(recorded);

		await selection.restore("p3", session, true);

		expect(links).toBe(0);
		expect(session.agent.toolHost).not.toBe(own);
		const texts = await runProbe(session.agent.toolHost, "/");
		expect(texts[0]).toContain("unreachable");
		expect(ranOnHand).toEqual([]);
	});

	it("the same reopen without a persona still links its recorded hand (control)", async () => {
		ranOnHand.length = 0;
		const selection = createHandSelection(await handDirectory([ROW]));
		const { session } = sessionWith(recorded);

		await selection.restore("p4", session, false);

		expect(links).toBe(1);
		expect(selection.selected("p4")).toBe("dev-b");
	});
});
