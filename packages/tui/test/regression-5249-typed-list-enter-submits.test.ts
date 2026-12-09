import assert from "node:assert";
import { describe, it } from "node:test";
import type { AutocompleteProvider } from "../src/autocomplete.ts";
import { Editor } from "../src/components/editor.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { defaultEditorTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

async function flushAutocomplete(): Promise<void> {
	await Promise.resolve();
	await new Promise((resolve) => setImmediate(resolve));
}

// The contract of CombinedAutocompleteProvider that senpi#5249 hinges on: a trigger token gets its own list, plain
// words get none, and a non-forced request after whitespace returns the working-directory listing with prefix "".
const provider: AutocompleteProvider = {
	async getSuggestions(lines, cursorLine, cursorCol, options) {
		const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
		const token = /(?:^|\s)([@#$]\S*)$/.exec(before)?.[1];
		if (token !== undefined) return { prefix: token, items: [{ value: `${token}-match`, label: "match" }] };
		if (options.force || /\s$/.test(before)) {
			return {
				prefix: "",
				items: [
					{ value: ".local/", label: ".local/" },
					{ value: "src/", label: "src/" },
				],
			};
		}
		return null;
	},
	applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
		const line = lines[cursorLine] ?? "";
		const next = [...lines];
		next[cursorLine] = line.slice(0, cursorCol - prefix.length) + item.value + line.slice(cursorCol);
		return { lines: next, cursorLine, cursorCol: cursorCol - prefix.length + item.value.length };
	},
};

function createEditor(): { editor: Editor; submitted: string[] } {
	const editor = new Editor(new TuiMainScreen(new VirtualTerminal(80, 24)), defaultEditorTheme);
	editor.setAutocompleteProvider(provider);
	const submitted: string[] = [];
	editor.onSubmit = (text) => submitted.push(text);
	return { editor, submitted };
}

const typedMessages = [
	"[From A / B / C] see #5110 for details. ",
	"[From A / B / C] use $HOME for it. ",
	"[From A / B / C] ping @x about it. ",
];

describe("senpi#5249: Enter after a typed message submits it", () => {
	it("submits when the refreshed list is an empty-prefix listing nobody asked for", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		for (const message of typedMessages) {
			const { editor, submitted } = createEditor();
			for (const char of message) editor.handleInput(char);
			t.mock.timers.tick(20);
			await flushAutocomplete();

			editor.handleInput("\r");
			await flushAutocomplete();

			assert.deepStrictEqual(submitted, [message.trim()], message);
			assert.strictEqual(editor.getText(), "", message);
		}
	});

	it("submits when Enter arrives before the open list has refreshed", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { editor, submitted } = createEditor();
		for (const char of "see #") editor.handleInput(char);
		t.mock.timers.tick(20);
		await flushAutocomplete();
		assert.strictEqual(editor.isShowingAutocomplete(), true);

		for (const char of "5110 for details. ") editor.handleInput(char);
		editor.handleInput("\r");
		await flushAutocomplete();

		assert.deepStrictEqual(submitted, ["see #5110 for details."]);
		assert.strictEqual(editor.getText(), "");
	});

	it("still accepts from a list opened on purpose: Tab on an empty prefix, or a token being typed", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const tab = createEditor();
		for (const char of "see ") tab.editor.handleInput(char);
		t.mock.timers.tick(20);
		await flushAutocomplete();
		tab.editor.handleInput("\t");
		await flushAutocomplete();
		tab.editor.handleInput("\r");
		await flushAutocomplete();
		assert.strictEqual(tab.editor.getText(), "see .local/");
		assert.deepStrictEqual(tab.submitted, []);

		const token = createEditor();
		for (const char of "ping @x") token.editor.handleInput(char);
		t.mock.timers.tick(20);
		await flushAutocomplete();
		token.editor.handleInput("\r");
		await flushAutocomplete();
		assert.strictEqual(token.editor.getText(), "ping @x-match");
		assert.deepStrictEqual(token.submitted, []);
	});
});
