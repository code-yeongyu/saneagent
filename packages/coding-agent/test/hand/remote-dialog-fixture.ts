// Shared rig for the C5.c (S26b) remote-dialog tests: a session whose tool calls run on a hand over an in-process link,
// with an RPC presenter standing in for the session's attached client.
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import {
	createRemoteToolHost,
	type Transport,
	type TransportFrame,
	UI_DIALOG_PLANE,
} from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { expect } from "vitest";
import type { ExtensionFactory, ExtensionUIContext } from "../../src/core/extensions/types.ts";
import { servePresentation, UI_PRESENTATION_PLANE } from "../../src/core/extensions/ui-presentation.ts";
import { serveDialog } from "../../src/core/extensions/ui-remote-dialog.ts";
import { createRpcUiPresenter } from "../../src/core/runtime/ui-broker.ts";
import { createHandSelection } from "../../src/modes/headless/hand-selection.ts";
import { createLooplessHandScopes } from "../../src/modes/rpc/remote-executor-scope.ts";
import type { RpcExtensionUIRequest } from "../../src/modes/rpc/rpc-types.ts";
import { createHarness, type Harness } from "../suite/harness.ts";
import { cleanupHands, handConfiguration, handDirs, openLink, startHandOn } from "./remote-hand-fixture.ts";

const harnesses: Harness[] = [];

export async function cleanupSplits(): Promise<void> {
	for (const harness of harnesses.splice(0)) harness.cleanup();
	await cleanupHands();
}

type Ask = (ui: ExtensionUIContext, timeout: number | undefined) => Promise<unknown>;

const ASKS: Readonly<Record<string, Ask>> = {
	select: (ui, timeout) => ui.select("Allow bash?", ["allow", "deny"], { timeout, toolCallId: "perm-1" }),
	confirm: (ui, timeout) => ui.confirm("Proceed?", "really", { timeout }),
	input: (ui, timeout) => ui.input("Sign-in code", "XXXX-XXXX", { timeout }),
};

/** Tool-only, so it runs on the hand: asks one dialog and reports the answer and whether it saw a UI. */
const asker: ExtensionFactory = (pi) => {
	pi.registerTool({
		name: "ask",
		label: "ask",
		description: "asks a dialog",
		parameters: Type.Object({}, { additionalProperties: true }),
		execute: async (_id, params, _signal, _update, ctx) => {
			const { kind, timeout } = params as { kind: string; timeout?: number };
			const answer = await ASKS[kind]?.(ctx.ui, timeout);
			return {
				content: [{ type: "text", text: `${kind}=${JSON.stringify(answer)} hasUI=${ctx.hasUI}` }],
				details: {},
			};
		},
	});
};

export interface Split {
	readonly frames: RpcExtensionUIRequest[];
	readonly raised: (method: string) => Promise<RpcExtensionUIRequest>;
	readonly respond: ReturnType<typeof createRpcUiPresenter>["respond"];
	readonly results: Promise<string[]>;
	/** Every frame the hand sent to the session, in order. */
	readonly handSent: readonly TransportFrame[];
	/** Sends a frame from the hand's end of the link, as a hand process (or anything holding its link) could. */
	readonly fromHand: Transport["send"];
}

/**
 * `selected`: the hand is chosen the way a headless engine chooses it (`createHandSelection`), not wired by hand.
 * `wakes`: the hand has a wake route to the loop, as the production hand entry does.
 */
export interface HandSetup {
	readonly selected?: boolean;
	readonly wakes?: boolean;
}

export async function split(
	calls: readonly [string, JsonObject][],
	brain: { serves: boolean } = { serves: true },
	handArgs: readonly string[] = [],
	hand: HandSetup = {},
): Promise<Split> {
	const harness = await createHarness({ extensionFactories: [asker] });
	harnesses.push(harness);
	const frames: RpcExtensionUIRequest[] = [];
	const waiters: Array<(frame: RpcExtensionUIRequest) => void> = [];
	const presenter = createRpcUiPresenter((frame) => {
		frames.push(frame);
		for (const waiter of [...waiters]) waiter(frame);
	});
	const raised = (method: string): Promise<RpcExtensionUIRequest> => {
		const seen = frames.find((frame) => frame.method === method);
		if (seen !== undefined) return Promise.resolve(seen);
		return new Promise((resolve) => {
			const waiter = (frame: RpcExtensionUIRequest): void => {
				if (frame.method !== method) return;
				waiters.splice(waiters.indexOf(waiter), 1);
				resolve(frame);
			};
			waiters.push(waiter);
		});
	};
	const runner = harness.getExtensionRunner();
	runner.setUIContext(presenter.ui, "rpc");
	const dirs = await handDirs("s26b");
	const link = openLink();
	const handSent: TransportFrame[] = [];
	const recordingHand: Transport = {
		send: (lane, payload) => {
			handSent.push({ lane, payload });
			return link.hand.send(lane, payload);
		},
		onFrame: (handler) => link.hand.onFrame(handler),
		inFlight: (lane) => link.hand.inFlight(lane),
		close: () => link.hand.close(),
	};
	const wakes = hand.wakes === true ? { offer: () => {}, closeScope: () => {} } : undefined;
	startHandOn(
		{ hand: recordingHand },
		createLooplessHandScopes(handConfiguration(dirs, handArgs), {
			extensionFactories: [asker],
			...(wakes === undefined ? {} : { wakes }),
		}),
	);
	if (hand.selected === true) {
		const selection = createHandSelection({
			list: () => [{ device: "dev-b", label: "Studio", platform: "linux", reachable: true }],
			link: () => ({ transport: link.brain, placement: "split-local" }),
		});
		expect(selection.select(harness.session.sessionId, harness.session, "dev-b")).toEqual({ ok: true });
	} else {
		harness.agent.toolHost = createRemoteToolHost({
			transport: link.brain,
			placement: "split-local",
			planes: {
				[UI_PRESENTATION_PLANE]: servePresentation(runner),
				...(brain.serves ? { [UI_DIALOG_PLANE]: serveDialog(runner) } : {}),
			},
		});
	}
	harness.setResponses([
		fauxAssistantMessage(
			calls.map(([name, args], index) => ({ ...fauxToolCall(name, args), id: `call-${index}` })),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("done"),
	]);
	const results = harness.session
		.prompt("go")
		.then(() =>
			harness.session.messages.flatMap((message) =>
				message.role === "toolResult"
					? [message.content.map((part) => (part.type === "text" ? part.text : "")).join("")]
					: [],
			),
		);
	return {
		frames,
		raised,
		respond: presenter.respond,
		results,
		handSent,
		fromHand: (lane, payload) => link.hand.send(lane, payload),
	};
}

/** The dialog raised where the session runs; a hand that settled without asking fails here with what it answered. */
export function asked(run: Split, method: string): Promise<RpcExtensionUIRequest> {
	return Promise.race([
		run.raised(method),
		run.results.then((results) => {
			throw new Error(`the hand settled without asking the session: ${results.join(" | ")}`);
		}),
	]);
}
