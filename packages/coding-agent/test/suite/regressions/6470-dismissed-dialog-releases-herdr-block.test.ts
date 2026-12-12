import { setKeybindings, Text } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { createFakeInteractiveMode } from "../helpers/ask-user-async-fake-mode.ts";

// senpi#6470: a host dialog removed without its own callbacks (replaced by another dialog or selector, or hidden by
// resetExtensionUI) never settled, so withBlockedHostDialog's `herdr:blocked` pair never closed and the pane stayed
// blocked with no dialog on screen.

type BlockedEvent = { active: boolean; id: string; label?: string };

const UNSETTLED = Symbol("unsettled");

/** The promise's value once pending callbacks have run, or UNSETTLED: an unsettled dialog fails at once instead of hanging. */
function settled<T>(promise: Promise<T>): Promise<T | typeof UNSETTLED> {
	return Promise.race([promise, new Promise<typeof UNSETTLED>((resolve) => setImmediate(() => resolve(UNSETTLED)))]);
}

beforeEach(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});

let cleanups: Array<() => void> = [];
afterEach(() => {
	for (const clean of cleanups.splice(0).reverse()) clean();
	cleanups = [];
});

function host() {
	const fake = createFakeInteractiveMode();
	const internals = fake as unknown as {
		extensionSelector?: { handleInput(data: string): void };
		hideExtensionSelector(): void;
		showSelector(create: (done: () => void) => { component: Text; focus: Text }): void;
	};
	const ui = fake.createExtensionUIContext();
	const blocked = () =>
		fake.session.emitExtensionEvent.mock.calls
			.filter(([channel]) => channel === "herdr:blocked")
			.map(([, data]) => data as BlockedEvent);
	const open = () => {
		const ids = new Set<string>();
		for (const event of blocked()) {
			if (event.active) ids.add(event.id);
			else ids.delete(event.id);
		}
		return ids;
	};
	return { fake, internals, ui, blocked, open };
}

describe("senpi#6470 a dismissed host dialog releases its herdr block", () => {
	it("a select replaced by another select settles as dismissed and closes its block", async () => {
		const h = host();
		const first = h.ui.select("Dialog A", ["a1", "a2"]);
		const second = h.ui.select("Dialog B", ["b1", "b2"]);

		expect(await settled(first)).toBeUndefined();
		expect(h.open().size).toBe(1);

		h.internals.extensionSelector?.handleInput("\r");
		expect(await settled(second)).toBe("b1");
		expect(h.open().size).toBe(0);
		expect(h.blocked().filter((event) => event.active)).toHaveLength(2);
	});

	it("an input replaced by a confirm settles as dismissed and closes its block", async () => {
		const h = host();
		const input = h.ui.input("Name?");
		const confirm = h.ui.confirm("Sure?", "");

		expect(await settled(input)).toBeUndefined();
		h.internals.extensionSelector?.handleInput("\r");
		expect(await settled(confirm)).toBe(true);
		expect(h.open().size).toBe(0);
	});

	it("a select hidden from outside its callbacks settles as dismissed", async () => {
		const h = host();
		const pending = h.ui.select("Dialog A", ["a1"]);

		h.internals.hideExtensionSelector();
		expect(await settled(pending)).toBeUndefined();
		expect(h.open().size).toBe(0);
	});

	it("a built-in selector replacing a dialog settles it as dismissed", async () => {
		const h = host();
		const pending = h.ui.select("Dialog A", ["a1"]);

		const component = new Text("built-in", 0, 0);
		h.internals.showSelector(() => ({ component, focus: component }));
		expect(await settled(pending)).toBeUndefined();
		expect(h.open().size).toBe(0);
	});

	it("an answered select still resolves with its choice", async () => {
		const h = host();
		const pending = h.ui.select("Dialog A", ["a1", "a2"]);

		h.internals.extensionSelector?.handleInput("\r");
		expect(await settled(pending)).toBe("a1");
		expect(h.blocked()).toHaveLength(2);
		expect(h.open().size).toBe(0);
	});
});
