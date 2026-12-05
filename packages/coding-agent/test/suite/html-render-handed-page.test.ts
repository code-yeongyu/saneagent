import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEventBus } from "../../src/core/event-bus.ts";
import htmlRenderExtension from "../../src/extensions/html-render/index.ts";
import {
	MAX_HANDED_PAGE_CHARACTERS,
	MAX_HANDED_PAGES_CHARACTERS,
} from "../../src/extensions/html-render/handed-pages.ts";
import { createShowHtmlPageTool, writeHtmlPage } from "../../src/extensions/html-render/tool.ts";
import { HOST_TOOL_ROUTE_CHANNEL } from "../../src/host-tools.ts";
import type { ExtensionAPI, ExtensionToolContext } from "../../src/core/extensions/types.ts";
import { MAX_RPC_LINE_CHARACTERS } from "../../src/modes/rpc/jsonl.ts";

// senpi#6899, senpi#6907: the page handed to the host in `details` rides every RPC record that carries
// the result, and all of a session's pages ride together in get_messages, get_tree and agent_end. A record
// over MAX_RPC_LINE_CHARACTERS drops an attach connection, so pages are inlined only within a per-page cap
// and a per-session budget; past either, a page is handed as written.

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DATA_PREFIX = "data:image/png;base64,";

type ShowHtmlPageTool = ReturnType<typeof createShowHtmlPageTool>;
type Result = Awaited<ReturnType<ShowHtmlPageTool["execute"]>>;

/**
 * A session that records each returned result the way the agent session appends it. A model call's context says
 * `issuedByModel`, as the session sets it; a call a tool or an extension makes (`origin: "tool"`) does not.
 */
function session(cwd: string, tool: ShowHtmlPageTool = createShowHtmlPageTool(new Map()), sessionId = randomUUID()) {
	const entries: unknown[] = [];
	const ctx = {
		cwd,
		hasUI: false,
		ui: undefined,
		tools: [],
		executeTool: () => Promise.reject(new Error("not used")),
		sessionManager: {
			getEntries: () => entries,
			entries: async function* () {
				yield* entries;
			},
			getSessionId: () => sessionId,
		},
	} as unknown as ExtensionToolContext;
	const record = (toolCallId: string, result: Result) =>
		entries.push({
			type: "message",
			id: toolCallId,
			message: { role: "toolResult", toolCallId, toolName: "show_html_page", ...result, isError: false },
		});
	const show = async (toolCallId: string, html: string, origin: "model" | "tool" = "model") => {
		const callCtx = { ...ctx, issuedByModel: origin === "model" };
		const result = await tool.execute(toolCallId, { html, title: "Shot" }, undefined, undefined, callCtx);
		const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
		return { result, text };
	};
	return { ctx, entries, record, show };
}

/** Loads the extension the way a session runtime does: one instance, its tool and its lifecycle handlers. */
function loadExtension() {
	let tool: ShowHtmlPageTool | undefined;
	const handlers = new Map<string, () => void>();
	const events = createEventBus();
	htmlRenderExtension({
		registerTool: (registered: ShowHtmlPageTool) => {
			tool = registered;
		},
		on: (event: string, handler: () => void) => handlers.set(event, handler),
		events,
	} as unknown as ExtensionAPI);
	if (tool === undefined) throw new Error("show_html_page was not registered");
	return {
		tool,
		emit: (event: string) => handlers.get(event)?.(),
		route: (execute: (toolCallId: string, args: { html: string; title: string }) => Promise<unknown>) =>
			events.emit(HOST_TOOL_ROUTE_CHANNEL, { name: "show_html_page", execute }),
	};
}

/** A page with one image whose inlined length is `target`, give or take under 4 characters. */
function pageInlinedTo(dir: string, name: string, target: number): { html: string; inlinedLength: number } {
	const path = join(dir, `${name}.png`);
	const html = `<img src="${path}">`;
	const fixed = html.length - path.length + DATA_PREFIX.length;
	const groups = Math.floor((target - fixed) / 4);
	writeFileSync(path, Buffer.concat([PNG_HEAD, Buffer.alloc(groups * 3 - PNG_HEAD.length, 7)]));
	return { html, inlinedLength: fixed + groups * 4 };
}

describe("senpi#6899: the page handed to the host stays under the RPC line limit", () => {
	let tempDir: string;
	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "senpi-6899-"));
	});
	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("hands the inlined page when it is just under the cap, and the result record fits one RPC line", async () => {
		const { html, inlinedLength } = pageInlinedTo(tempDir, "shot", MAX_HANDED_PAGE_CHARACTERS);
		expect(inlinedLength).toBeLessThanOrEqual(MAX_HANDED_PAGE_CHARACTERS);
		expect(inlinedLength).toBeGreaterThan(MAX_HANDED_PAGE_CHARACTERS - 4);

		const { result, text } = await session(tempDir).show("call-6899", html);

		expect(result.details.imagesInlined).toBe(true);
		expect(result.details.html.length).toBe(inlinedLength);
		expect(result.details.html.startsWith(`<img src="${DATA_PREFIX}`)).toBe(true);
		expect(text).toContain("Local images were inlined.");
		const record = JSON.stringify({ type: "tool_execution_end", toolCallId: "call-6899", result });
		expect(record.length).toBeLessThan(MAX_RPC_LINE_CHARACTERS);
	});

	it("hands the page as written when inlining takes it over the cap, keeps the inlined saved copy, and says so", async () => {
		const { html, inlinedLength } = pageInlinedTo(tempDir, "shot", MAX_HANDED_PAGE_CHARACTERS + 4);
		expect(inlinedLength).toBeGreaterThan(MAX_HANDED_PAGE_CHARACTERS);

		const { result, text } = await session(tempDir).show("call-6899", html);

		expect(result.details.imagesInlined).toBe(false);
		expect(result.details.html).toBe(html);
		expect(readFileSync(result.details.path, "utf8")).toContain(DATA_PREFIX);
		expect(text).toContain(
			`with them the page is ${inlinedLength} characters, over the ${MAX_HANDED_PAGE_CHARACTERS} a page can carry to a viewer, so a viewer on another machine will not see the images.`,
		);
	});

	it("writes a page that only names a missing image path in text or code, and leaves the path as written", async () => {
		const named = join(tempDir, "out.png");
		const html = `<p>The chart is saved to <code>"${named}"</code>.</p>`;

		const { result } = await session(tempDir).show("call-named", html);

		expect(result.details.html).toBe(html);
		expect(result.details.imagesInlined).toBe(true);
	});
});

describe("senpi#6907: a session's handed pages together stay under the RPC line limit", () => {
	let tempDir: string;
	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "senpi-6907-"));
	});
	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("inlines pages near the per-page cap until the session budget is spent, and get_messages of eight such pages fits one line", async () => {
		const { record, show, entries } = session(tempDir);
		const pageSize = MAX_HANDED_PAGE_CHARACTERS - 100_000;
		const inlinedPerBudget = Math.floor(MAX_HANDED_PAGES_CHARACTERS / pageSize);
		const outcomes: { inlined: boolean; text: string; resultText: unknown; inlinedLength: number }[] = [];
		for (let index = 0; index < 8; index++) {
			const { html, inlinedLength } = pageInlinedTo(tempDir, `page-${index}`, pageSize);
			const { result, text } = await show(`call-${index}`, html);
			record(`call-${index}`, result);
			outcomes.push({
				inlined: result.details.imagesInlined,
				text,
				resultText: result.details.resultText,
				inlinedLength,
			});
		}
		const handedBeforeRefusal = outcomes
			.slice(0, inlinedPerBudget)
			.reduce((total, outcome) => total + outcome.inlinedLength, 0);

		expect(outcomes.map((outcome) => outcome.inlined)).toEqual(
			Array.from({ length: 8 }, (_, index) => index < inlinedPerBudget),
		);
		expect(outcomes[inlinedPerBudget]?.text).toContain(
			`this session's pages already carry ${handedBeforeRefusal} of the ${MAX_HANDED_PAGES_CHARACTERS} characters`,
		);
		// senpi#6934: the details name the text the result carries, the over-budget one included.
		expect(outcomes.map((outcome) => outcome.resultText)).toEqual(outcomes.map((outcome) => outcome.text));
		const getMessages = JSON.stringify({
			type: "response",
			command: "get_messages",
			success: true,
			data: { messages: entries.map((entry) => (entry as { message: unknown }).message) },
		});
		expect(getMessages.length).toBeLessThan(MAX_RPC_LINE_CHARACTERS);
	});

	it("counts a concurrent call's page before its result is recorded, so two pages racing for the last room do not both inline", async () => {
		const { record, show } = session(tempDir);
		const pageSize = MAX_HANDED_PAGE_CHARACTERS - 100_000;
		for (let index = 0; index < 2; index++) {
			const { result } = await show(`call-${index}`, pageInlinedTo(tempDir, `page-${index}`, pageSize).html);
			record(`call-${index}`, result);
		}

		const racing = await Promise.all(
			[2, 3].map((index) => show(`call-${index}`, pageInlinedTo(tempDir, `page-${index}`, pageSize).html)),
		);

		expect(racing.map(({ result }) => result.details.imagesInlined).sort()).toEqual([false, true]);
	});

	it("inlines a path the page loads and leaves the same path mentioned in text as written", async () => {
		const chart = join(tempDir, "chart.png");
		writeFileSync(chart, PNG_HEAD);
		const html = `<p>Saved to <code>"${chart}"</code></p><img src="${chart}">`;

		const { result } = await session(tempDir).show("call-mixed", html);

		expect(result.details.html).toBe(
			`<p>Saved to <code>"${chart}"</code></p><img src="${DATA_PREFIX}${PNG_HEAD.toString("base64")}">`,
		);
	});

	it("never reads an image only mentioned in text, so a mentioned file over the image limit does not refuse the page", async () => {
		const big = join(tempDir, "big.png");
		writeFileSync(big, Buffer.concat([PNG_HEAD, Buffer.alloc(11 * 1024 * 1024, 1)]));
		const html = `<pre>const shot = "${big}";</pre>`;

		const { result } = await session(tempDir).show("call-big-mention", html);

		expect(result.details.html).toBe(html);
	});
});

describe("senpi#5045: a page a host route serves rides the same transcript", () => {
	let tempDir: string;
	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "senpi-5045-"));
	});
	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("counts routed pages against the session budget and hands a routed page as written past it", async () => {
		const extension = loadExtension();
		extension.route((_toolCallId, args) => writeHtmlPage(args, tempDir));
		const { show } = session(tempDir, extension.tool);
		const pageSize = MAX_HANDED_PAGE_CHARACTERS - 100_000;
		const pagesPerBudget = Math.floor(MAX_HANDED_PAGES_CHARACTERS / pageSize);
		for (let index = 0; index < pagesPerBudget; index++) {
			const { result } = await show(`routed-${index}`, pageInlinedTo(tempDir, `routed-${index}`, pageSize).html);
			expect(result.details.imagesInlined).toBe(true);
		}

		const { html } = pageInlinedTo(tempDir, "over", pageSize);
		const { result, text } = await show("over", html);

		expect(result.details.imagesInlined).toBe(false);
		expect(result.details.html).toBe(html);
		expect(text).toContain("The page was shown to the reader inline above your reply.");
		expect(text).toContain(
			`of the ${MAX_HANDED_PAGES_CHARACTERS} characters of images a session can carry to a viewer`,
		);
	});
});

describe("senpi#6924: the ledger of not-yet-recorded pages lives and ends with its session", () => {
	let tempDir: string;
	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "senpi-6924-"));
	});
	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	const pageSize = MAX_HANDED_PAGE_CHARACTERS - 100_000;
	const pagesPerBudget = Math.floor(MAX_HANDED_PAGES_CHARACTERS / pageSize);

	/** Hands pages in one session without recording their results, until the budget refuses one. */
	async function fillWithUnrecordedPages(show: ReturnType<typeof session>["show"]) {
		for (let index = 0; index < pagesPerBudget; index++) {
			const { result } = await show(`fill-${index}`, pageInlinedTo(tempDir, `fill-${index}`, pageSize).html);
			expect(result.details.imagesInlined).toBe(true);
		}
		const { result } = await show("refused", pageInlinedTo(tempDir, "refused", pageSize).html);
		expect(result.details.imagesInlined).toBe(false);
	}

	it.each(["agent_end", "session_shutdown"])(
		"forgets pages handed but never recorded once %s fires, without another show_html_page call",
		async (event) => {
			const extension = loadExtension();
			const { show } = session(tempDir, extension.tool);
			await fillWithUnrecordedPages(show);

			extension.emit(event);

			const { result } = await show("after", pageInlinedTo(tempDir, "after", pageSize).html);
			expect(result.details.imagesInlined).toBe(true);
		},
	);

	it("keeps no ledger across session runtimes on one host: a new runtime for the same session starts empty", async () => {
		const sessionId = randomUUID();
		const first = loadExtension();
		await fillWithUnrecordedPages(session(tempDir, first.tool, sessionId).show);

		const runtimes = Array.from({ length: 10 }, () => loadExtension());
		const outcomes = await Promise.all(
			runtimes.map(async (runtime, index) => {
				const { show } = session(tempDir, runtime.tool, sessionId);
				const { result } = await show(`next-${index}`, pageInlinedTo(tempDir, `next-${index}`, pageSize).html);
				return result.details.imagesInlined;
			}),
		);

		expect(outcomes.every(Boolean)).toBe(true);
	});
});

describe("senpi#6910: nested calls, pages handed as written, and images a script loads", () => {
	let tempDir: string;
	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "senpi-6910-"));
	});
	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("a call another tool makes through ctx.executeTool neither spends nor keeps the session's budget", async () => {
		const { show } = session(tempDir);
		const pageSize = MAX_HANDED_PAGE_CHARACTERS - 100_000;
		const nestedCount = Math.floor(MAX_HANDED_PAGES_CHARACTERS / pageSize) + 1;
		const nested: boolean[] = [];
		for (let index = 1; index <= nestedCount; index++) {
			const { html } = pageInlinedTo(tempDir, `nested-${index}`, pageSize);
			const { result } = await show(`call-eval/${index}`, html, "tool");
			nested.push(result.details.imagesInlined);
		}

		const { result } = await show("call-after", pageInlinedTo(tempDir, "after", pageSize).html);

		expect(nested).toEqual(Array.from({ length: nestedCount }, () => true));
		expect(result.details.imagesInlined).toBe(true);
	});

	// senpi#6915: pi.executeTool() gives its call the id `codemode-<uuid>`, with no `/`, yet no message records it.
	it("a call an extension makes through pi.executeTool neither spends nor keeps the session's budget", async () => {
		const { show } = session(tempDir);
		const pageSize = MAX_HANDED_PAGE_CHARACTERS - 100_000;
		for (let index = 0; index <= Math.floor(MAX_HANDED_PAGES_CHARACTERS / pageSize); index++) {
			const { html } = pageInlinedTo(tempDir, `extension-${index}`, pageSize);
			const { result } = await show(`codemode-${randomUUID()}`, html, "tool");
			expect(result.details.imagesInlined).toBe(true);
		}

		const { result } = await show("call-after-extension", pageInlinedTo(tempDir, "after", pageSize).html);

		expect(result.details.imagesInlined).toBe(true);
	});

	it("does not count a page handed as written against the budget, and hands it exactly as written", async () => {
		const { record, show } = session(tempDir);
		for (let index = 0; index < 3; index++) {
			const { html } = pageInlinedTo(tempDir, `over-${index}`, MAX_HANDED_PAGE_CHARACTERS + 4);
			const { result } = await show(`call-over-${index}`, html);
			record(`call-over-${index}`, result);
			expect(result.details).toMatchObject({ imagesInlined: false, html });
		}
		const pageSize = MAX_HANDED_PAGE_CHARACTERS - 100_000;
		const inlined: boolean[] = [];
		for (let index = 0; index < Math.floor(MAX_HANDED_PAGES_CHARACTERS / pageSize); index++) {
			const { result } = await show(`call-image-${index}`, pageInlinedTo(tempDir, `image-${index}`, pageSize).html);
			record(`call-image-${index}`, result);
			inlined.push(result.details.imagesInlined);
		}

		expect(inlined.every(Boolean)).toBe(true);
	});

	it("inlines an image a script loads from an object literal", async () => {
		const chart = join(tempDir, "chart.png");
		writeFileSync(chart, PNG_HEAD);
		const html = `<img id="shot"><script>const shot = { src: "${chart}", alt: "chart" }; document.getElementById("shot").src = shot.src;</script>`;

		const { result } = await session(tempDir).show("call-object", html);

		expect(result.details.html).toBe(html.replace(chart, DATA_PREFIX + PNG_HEAD.toString("base64")));
	});

	it("inlines every image of a path array a script assigns later", async () => {
		const first = join(tempDir, "first.png");
		const second = join(tempDir, "second.png");
		writeFileSync(first, PNG_HEAD);
		writeFileSync(second, PNG_HEAD);
		const html = `<img id="shot"><script>const shots = ['${first}', '${second}']; let at = 0; setInterval(() => { document.getElementById("shot").src = shots[at++ % shots.length]; }, 1000);</script>`;

		const { result } = await session(tempDir).show("call-array", html);

		expect(result.details.html).not.toContain(first);
		expect(result.details.html).not.toContain(second);
		expect(result.details.html.split(DATA_PREFIX)).toHaveLength(3);
	});

	it("refuses a page whose script loads a missing image, naming the path", async () => {
		const missing = join(tempDir, "missing.png");
		const html = `<script>const shots = ["${missing}"];</script>`;

		await expect(session(tempDir).show("call-missing", html)).rejects.toThrow(
			`These local images could not be read: ${missing}.`,
		);
	});

	it("leaves a missing path only mentioned in prose, a code sample or an escaped tag as written", async () => {
		const missing = join(tempDir, "missing.png");
		const html =
			`<title>"${missing}"</title><p>Saved to "${missing}".</p>` +
			`<pre><code>const shot = { src: "${missing}" };</code></pre>` +
			`<pre>&lt;img src="${missing}"&gt;</pre><!-- <img src="${missing}"> -->`;

		const { result } = await session(tempDir).show("call-mentions", html);

		expect(result.details.html).toBe(html);
	});
});
