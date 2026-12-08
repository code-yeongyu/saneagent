import { AsyncLocalStorage } from "node:async_hooks";
import type { JsonValue } from "@earendil-works/pi-ai";
import { type NestedRequest, type PlaneHandler, UI_DIALOG_PLANE } from "@earendil-works/pi-agent-core";
import { RuntimeUiBroker } from "../runtime/ui-broker.ts";
import { type ExtensionRunner, noOpUIContext } from "./runner.ts";
import type { ExtensionUIContext } from "./types.ts";
import { survivesPlane } from "./ui-plane-data.ts";
import { remoteDialogs, serveDialog } from "./ui-remote-dialog.ts";

/**
 * The presentation port (brain/hand split S30). UI an extension produces on the hand while it runs a call (widgets,
 * notices, status, titles, editor text, ...) goes to the loop that owns the call as requests on the call's nested
 * plane, in the order it was produced, and that loop's UI presents it: the UI of the session the client is attached to.
 * Dialogs are not presentations; they stay on the UI broker and the remote dialog path. A fused session never builds
 * the port: its extensions call the attached UI directly.
 */
export const UI_PRESENTATION_PLANE = "ui-presentation";

/** The `ExtensionUIContext` calls that present something and answer nothing, so a port can carry them. */
const PRESENTATION_METHODS = [
	"notify",
	"setStatus",
	"setSubagentCost",
	"setWorkingMessage",
	"setWorkingVisible",
	"setWorkingIndicator",
	"setHiddenThinkingLabel",
	"setWidget",
	"setTitle",
	"setProgramStatus",
	"pasteToEditor",
	"setEditorText",
	"setToolsExpanded",
] as const satisfies readonly (keyof ExtensionUIContext)[];

export type PresentationMethod = (typeof PRESENTATION_METHODS)[number];

const PRESENTATIONS: ReadonlySet<string> = new Set(PRESENTATION_METHODS);

const isPresentation = (method: unknown): method is PresentationMethod =>
	typeof method === "string" && PRESENTATIONS.has(method);

const transportable = (args: readonly unknown[]): boolean =>
	args.every((arg) => arg === undefined || survivesPlane(arg));

/** `undefined` arguments are meaningful (`setStatus(key, undefined)` clears), so they travel as explicit markers. */
const UNDEFINED = { $undefined: true } as const;
const encode = (args: readonly unknown[]): JsonValue =>
	args.map((arg) => (arg === undefined ? UNDEFINED : JSON.parse(JSON.stringify(arg)))) as JsonValue;
const isUndefinedMarker = (value: unknown): boolean =>
	typeof value === "object" &&
	value !== null &&
	!Array.isArray(value) &&
	Object.keys(value).length === 1 &&
	(value as Record<string, unknown>).$undefined === true;
const decode = (args: readonly unknown[]): unknown[] => args.map((arg) => (isUndefinedMarker(arg) ? undefined : arg));

type PresentationFn = (...args: unknown[]) => void;

const PRESENTATION_ONLY = Symbol("presentation-only UI");

/**
 * A port presents, but it cannot answer a dialog, so a runner whose UI is a port reports `hasUI` false: an extension
 * that asks only when there is a UI keeps the path it takes without one, as before the port.
 */
export const isPresentationOnly = (ui: ExtensionUIContext | undefined): boolean =>
	ui !== undefined && Object.hasOwn(ui, PRESENTATION_ONLY);

/** One call's port: the UI its handlers and tool see, and the drain the call awaits before it ends. */
export interface PresentationPort {
	readonly ui: ExtensionUIContext;
	/** Waits for every presentation made so far to be presented; never rejects. */
	close(): Promise<void>;
}

/**
 * Opens the port for one running call. Presentations are sent one at a time, in order; dialogs, reads and anything
 * that does not survive the plane stay on `base` (the UI the hand had before the port). After `close`, presentations
 * fall back to `base` too: the call they belonged to has ended, and with it the plane they would have ridden.
 *
 * Presentation is best-effort relative to the call: it never changes the call's result or error. When the loop cannot
 * take a presentation (a loop that serves no `ui-presentation` plane, a refused request), that one and every later one
 * are presented on `base` instead, as without the port, and the failure goes to `onUndelivered`, once.
 */
export function openPresentationPort(
	nested: NestedRequest,
	base: ExtensionUIContext = noOpUIContext,
	onUndelivered: (error: unknown) => void = () => {},
	dialogs = false,
): PresentationPort {
	let closed = false;
	let undeliverable = false;
	let chain: Promise<void> = Promise.resolve();
	const presentHere = (method: PresentationMethod, args: readonly unknown[]): void => {
		try {
			(base[method] as PresentationFn | undefined)?.apply(base, [...args]);
		} catch (error) {
			onUndelivered(error);
		}
	};
	const send = (method: PresentationMethod, args: readonly unknown[]): void => {
		chain = chain.then(async () => {
			if (undeliverable) return presentHere(method, args);
			try {
				await nested(UI_PRESENTATION_PLANE, { method, args: encode(args) });
			} catch (error) {
				undeliverable = true;
				onUndelivered(error);
				presentHere(method, args);
			}
		});
	};
	const presentations = Object.fromEntries(
		PRESENTATION_METHODS.map((method) => [
			method,
			(...args: unknown[]): void => {
				if (closed || !transportable(args)) {
					(base[method] as PresentationFn | undefined)?.apply(base, args);
					return;
				}
				send(method, args);
			},
		]),
	);
	// With the loop serving dialogs (S26b) the port answers them, so the hand has a UI; without, it only presents.
	const answers = dialogs ? remoteDialogs(nested, base, () => closed) : { [PRESENTATION_ONLY]: true };
	const ui = { ...base, ...presentations, ...answers } as ExtensionUIContext;
	// `base` can itself be presentation-only (the wake route's late UI); a port that answers dialogs is a UI either way.
	if (dialogs) Reflect.deleteProperty(ui, PRESENTATION_ONLY);
	return {
		ui,
		close() {
			closed = true;
			return chain;
		},
	};
}

/** Where the loop runs: presents a forwarded presentation on this runner's UI (the attached client's). */
export function servePresentation(runner: Pick<ExtensionRunner, "getUIContext">): PlaneHandler {
	return async (body) => {
		const { method, args } = parsePresentation(body);
		const ui = runner.getUIContext();
		(ui[method] as PresentationFn | undefined)?.apply(ui, decode(args));
		return null;
	};
}

/**
 * The UI planes a session serves for the calls it sends to a hand: the hand's presentations are presented, and its
 * dialogs asked, on the session's own UI (S30, S26b).
 */
export function sessionUiPlanes(runner: Pick<ExtensionRunner, "getUIContext">): Record<string, PlaneHandler> {
	return { [UI_PRESENTATION_PLANE]: servePresentation(runner), [UI_DIALOG_PLANE]: serveDialog(runner) };
}

function parsePresentation(body: JsonValue): { method: PresentationMethod; args: readonly JsonValue[] } {
	if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error("malformed ui presentation");
	const { method, args } = body as { readonly method?: JsonValue; readonly args?: JsonValue };
	if (!Array.isArray(args)) throw new Error("malformed ui presentation");
	if (!isPresentation(method)) throw new Error(`unknown ui presentation ${String(method)}`);
	return { method, args };
}

/**
 * The hand's UI broker: while a call that carries its nested plane runs, its extensions' UI is that call's port, and
 * the call ends only after its presentations are presented. Outside such a call it is the broker it extends: unbound
 * until a presenter attaches, exactly as before.
 */
export class PresentationBroker extends RuntimeUiBroker {
	readonly #calls = new AsyncLocalStorage<ExtensionUIContext>();
	readonly #onUndelivered: (error: unknown) => void;
	readonly #late: ExtensionUIContext | undefined;

	/**
	 * `onUndelivered` hears each call's first presentation the loop could not take; the call itself is unaffected.
	 * `lateNotify` (H3) takes the notices made outside any call, or after the call that made them ended, which would
	 * otherwise reach no UI: on a hand it is the wake route to the loop. Without a presenter it never answers a dialog.
	 */
	constructor(onUndelivered: (error: unknown) => void, lateNotify?: ExtensionUIContext["notify"]) {
		super();
		this.#onUndelivered = onUndelivered;
		this.#late =
			lateNotify === undefined
				? undefined
				: Object.assign({ ...noOpUIContext, notify: lateNotify }, { [PRESENTATION_ONLY]: true });
	}

	override get presenter(): ExtensionUIContext | undefined {
		return this.#calls.getStore() ?? super.presenter ?? this.#late;
	}

	async present<T>(nested: NestedRequest | undefined, planes: readonly string[], run: () => Promise<T>): Promise<T> {
		if (nested === undefined) return run();
		const port = openPresentationPort(
			nested,
			super.presenter ?? this.#late ?? noOpUIContext,
			this.#onUndelivered,
			planes.includes(UI_DIALOG_PLANE),
		);
		try {
			return await this.#calls.run(port.ui, run);
		} finally {
			await port.close();
		}
	}
}
