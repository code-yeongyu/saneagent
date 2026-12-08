import { StringEnum, type TextContent } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { modelOnlyText } from "../../../../tools/model-only-text.ts";
import { defineTool } from "../../../types.ts";

import { convertHtml, htmlToMarkdown, htmlToText, stripScripts } from "./content.lazy.ts";
import { clampTimeout, fetchUrl, type WebfetchFormat } from "./fetcher.ts";
import { assertSourceRetrieved } from "./source-denial.ts";
import {
	BrowserSkillError,
	type ConnectedBrowser,
	createBrowserSkillRenderer,
	type PageRenderer,
	type RenderedPage,
	type WebfetchBrowserSkip,
} from "./browser-skill.ts";
import {
	isSignedInHost,
	readSignedInBrowserSettings,
	SIGNED_IN_HOSTS_SETTING,
	type SignedInBrowserSettings,
} from "./signed-in-hosts.ts";

const BROWSER_ENV = "PI_WEBFETCH_BROWSER";
// Share of the call's timeout the signed-in read may spend, so a skip still leaves time for the anonymous fetch.
const SIGNED_IN_BUDGET_SHARE = 0.6;
// A rendered read gets at least this long; with less of the call's timeout left it is skipped.
const MIN_RENDER_BUDGET_MS = 3_000;

const WEBFETCH_FORMATS = ["markdown", "text", "html"] as const;

const Params = Type.Object({
	url: Type.String({ description: "The URL to fetch content from" }),
	format: Type.Optional(
		StringEnum(["markdown", "text", "html"] as const, {
			description: "The format to return the content in. Defaults to markdown.",
		}),
	),
	timeout: Type.Optional(
		Type.Number({
			description:
				"Optional timeout in seconds. Defaults to 30; a missing, zero or negative value means 30. Maximum 120.",
		}),
	),
});

export interface WebfetchDetails {
	url: string;
	finalUrl: string;
	format: WebfetchFormat;
	status: number;
	statusText: string;
	contentType: string;
	bytes: number;
	timeoutSeconds: number;
	converted: boolean;
	/** Whether the network response body was truncated at the {@link MAX_RESPONSE_SIZE_BYTES} fetch limit. */
	truncated: boolean;
	/** Whether the text handed to the model was capped below the raw content size. */
	outputTruncated: boolean;
	/** Byte length of the text handed to the model (excluding the truncation notice). */
	outputBytes: number;
	/** Byte length of the full converted text before the output cap. */
	outputTotalBytes: number;
	/** Whether the text came from a rendered read because the static HTML was an empty app shell. */
	rendered: boolean;
	/** Why an app shell was not replaced by its rendered read, when it was not. */
	renderSkipped?: WebfetchBrowserSkip;
	/** The connected browser that read the page, when one did. */
	browser?: ConnectedBrowser;
	/** `signed-in-browser` when a host the user listed was read through their connected browser. */
	route: "http" | "signed-in-browser";
	/** Why a listed host fell back to the anonymous read, when it did. */
	signedInSkipped?: WebfetchBrowserSkip;
}

export interface WebfetchProgressDetails {
	phase: "fetching" | "downloading" | "converting" | "rendering";
	url: string;
	format: WebfetchFormat;
	timeoutSeconds: number;
	bytesRead?: number;
	totalBytes?: number;
	progress: {
		activity: string;
		startedAt: number;
		maxWaitMs: number;
	};
}

export type WebfetchRenderDetails = WebfetchDetails | WebfetchProgressDetails;

export type { WebfetchBrowserSkip } from "./browser-skill.ts";

export interface WebfetchToolOptions {
	/** Reads app-shell pages rendered; defaults to the user's BrowserSkill-connected browser. */
	readonly renderer?: PageRenderer;
	/** The user's signed-in hosts; defaults to `webfetch.signedInBrowser` in the global settings file. */
	readonly signedInSettings?: () => SignedInBrowserSettings;
}

export const webfetch = createWebfetchTool();

export function createWebfetchTool(options: WebfetchToolOptions = {}) {
	const renderer = options.renderer ?? createBrowserSkillRenderer();
	const signedInSettings = options.signedInSettings ?? (() => readSignedInBrowserSettings());
	return defineTool<typeof Params, WebfetchRenderDetails>({
		name: "webfetch",
		runs: "brain",
		workspaceEffect: "read",
		label: "Web Fetch",
		description:
			"Fetches content from a URL and returns it as markdown, plain text, or HTML. " +
			"A response over 5MB fails with an error instead of returning partial content, and the text handed back is capped at 50KB with a truncation notice.",
		promptSnippet: "webfetch: retrieve URL content as markdown, text, or html",
		fullPromptGuidelines: [
			"Use webfetch when a specific URL must be retrieved.",
			"Prefer markdown format unless raw HTML or plain text is explicitly needed.",
			"The tool is read-only and does not modify files.",
		],
		parameters: Params,
		async execute(_toolCallId, params, signal, onUpdate, _ctx) {
			const format = parseWebfetchFormat(params.format);
			const timeoutSeconds = clampTimeout(params.timeout);
			const startedAt = Date.now();
			const progress = {
				activity: `fetching ${params.url}`,
				startedAt,
				maxWaitMs: timeoutSeconds * 1000,
			};
			let downloadedTotalBytes: number | undefined;
			const emitProgress = (details: WebfetchProgressDetails): void => {
				onUpdate?.({
					content: [
						{
							type: "text",
							text: `Fetching ${params.url} as ${format} (timeout ${timeoutSeconds}s)`,
						},
					],
					details,
				});
			};
			emitProgress({
				phase: "fetching",
				url: params.url,
				format,
				timeoutSeconds,
				progress,
			});

			const settings = signedInSettings();
			let signedInSkipped: WebfetchBrowserSkip | undefined;
			let signedInPage: RenderedPage | undefined;
			let signedInBrowser: ConnectedBrowser | undefined;
			if (isSignedInHost(params.url, settings.hosts)) {
				if (isBrowserEnabled()) {
					emitProgress({ phase: "rendering", url: params.url, format, timeoutSeconds, progress });
					// The call's timeout covers BOTH routes: a signed-in read that skips leaves the rest of the
					// budget for the anonymous fetch, so one call never spends twice the time the caller asked for.
					const browserBudgetMs = Math.max(1, Math.floor(timeoutSeconds * 1000 * SIGNED_IN_BUDGET_SHARE));
					const outcome = await readSignedIn(renderer, params.url, settings, browserBudgetMs, signal);
					signedInPage = outcome.page;
					signedInBrowser = outcome.browser;
					signedInSkipped = outcome.skipped;
				} else {
					signedInSkipped = { reason: "disabled", message: `${BROWSER_ENV}=0 turns browser reads off` };
				}
			}
			const leftSeconds = Math.max(1, Math.ceil((startedAt + timeoutSeconds * 1000 - Date.now()) / 1000));
			const fetched = signedInPage
				? pageAsFetchResult(signedInPage, await stripScripts(signedInPage.html, signedInPage.url))
				: await fetchUrl({
						url: params.url,
						format,
						timeoutSeconds: leftSeconds,
						...(signal === undefined ? {} : { signal }),
						onProgress: (bytesRead, totalBytes) => {
							downloadedTotalBytes = totalBytes;
							emitProgress({
								phase: "downloading",
								url: params.url,
								format,
								timeoutSeconds,
								bytesRead,
								...(totalBytes === undefined ? {} : { totalBytes }),
								progress,
							});
						},
					});
			const raw = new TextDecoder().decode(fetched.body);
			const contentType = fetched.contentType.toLowerCase();
			emitProgress({
				phase: "converting",
				url: params.url,
				format,
				timeoutSeconds,
				bytesRead: fetched.bytes,
				...(downloadedTotalBytes === undefined ? {} : { totalBytes: downloadedTotalBytes }),
				progress,
			});
			const isHtml = contentType.includes("text/html") || contentType.includes("application/xhtml+xml");
			let text = raw;
			let converted = false;
			let rendered = signedInPage !== undefined;
			let renderSkipped: WebfetchBrowserSkip | undefined;
			let browser: ConnectedBrowser | undefined = signedInBrowser;
			let renderTruncated = false;
			let renderedUrl: string | undefined;
			let renderedHtml: string | undefined;

			if (isHtml && format !== "html") {
				const convert = format === "markdown" ? htmlToMarkdown : htmlToText;
				const staticPage = await convertHtml(raw, fetched.url, format);
				text = staticPage.text;
				converted = true;
				// A refused response fails below whatever a browser would show, so it opens no browser.
				if (!signedInPage && fetched.status < 400 && staticPage.appShell) {
					const budgetMs = startedAt + timeoutSeconds * 1000 - Date.now();
					let outcome: RenderOutcome = {
						skipped: { reason: "disabled", message: `${BROWSER_ENV}=0 turns browser reads off` },
					};
					if (isBrowserEnabled()) {
						emitProgress({ phase: "rendering", url: params.url, format, timeoutSeconds, progress });
						outcome = await readRendered(renderer, fetched.url, budgetMs, convert, text, signal);
					}
					if (outcome.text !== undefined) {
						text = outcome.text;
						rendered = true;
						browser = outcome.browser;
						renderTruncated = outcome.truncated === true;
						renderedUrl = outcome.url;
						renderedHtml = outcome.html;
					} else {
						renderSkipped = outcome.skipped;
					}
				}
			}

			assertSourceRetrieved({
				url: params.url,
				finalUrl: renderedUrl ?? fetched.url,
				status: fetched.status,
				// A rendered read is judged by the page the browser showed, which can be a challenge the static shell was not.
				raw: renderedHtml ?? raw,
				isHtml,
				text,
				emptyExplained: renderSkipped !== undefined,
			});
			const capped = capWebfetchOutput(text);

			const details: WebfetchDetails = {
				url: params.url,
				// A rendered read reports the URL its text came from, which can differ from the static response's.
				finalUrl: renderedUrl ?? fetched.url,
				format,
				status: fetched.status,
				statusText: fetched.statusText,
				contentType: fetched.contentType,
				bytes: fetched.bytes,
				timeoutSeconds,
				converted,
				truncated: fetched.truncated || renderTruncated,
				outputTruncated: capped.truncated,
				outputBytes: capped.outputBytes,
				outputTotalBytes: capped.totalBytes,
				rendered,
				...(renderSkipped === undefined ? {} : { renderSkipped }),
				...(browser === undefined ? {} : { browser }),
				route: signedInPage ? "signed-in-browser" : "http",
				...(signedInSkipped === undefined ? {} : { signedInSkipped }),
			};

			const notices = [
				capped.notice,
				signedInPage ? undefined : renderNotice(rendered, renderer.name, renderSkipped),
				signedInNotice(signedInPage !== undefined, renderer.name, signedInSkipped),
			].filter((notice): notice is string => notice !== undefined);
			const content: TextContent[] = [
				{ type: "text", text: notices.length === 0 ? capped.text : `${capped.text}\n` },
			];
			for (const notice of notices) content.push(modelOnlyText(notice));
			return {
				content,
				details,
			};
		},
	});
}

function isBrowserEnabled(): boolean {
	const value = process.env[BROWSER_ENV]?.trim().toLowerCase();
	return !(value === "0" || value === "false" || value === "no" || value === "off");
}

interface RenderOutcome {
	readonly text?: string;
	/** The rendered page's HTML with its scripts removed. */
	readonly html?: string;
	readonly url?: string;
	readonly browser?: ConnectedBrowser;
	readonly truncated?: boolean;
	readonly skipped?: WebfetchBrowserSkip;
}

/** Renders an unlisted app shell in an incognito window; any failure keeps the static text and says why. */
async function readRendered(
	renderer: PageRenderer,
	url: string,
	budgetMs: number,
	convert: (html: string, url: string) => Promise<string>,
	staticText: string,
	signal: AbortSignal | undefined,
): Promise<RenderOutcome> {
	if (budgetMs < MIN_RENDER_BUDGET_MS) {
		return { skipped: { reason: "no_time_left", message: "no time was left in the request timeout to render it" } };
	}
	try {
		const { page, browser } = await renderer.render(url, {
			mode: "incognito",
			timeoutMs: budgetMs,
			...(signal === undefined ? {} : { signal }),
		});
		const html = await stripScripts(page.html, page.url);
		const text = await convert(html, page.url);
		if (text.trim().length <= staticText.trim().length) {
			return { skipped: { reason: "no_more_text", message: "the rendered page had no more text" } };
		}
		return { text, html, url: page.url, browser, truncated: page.truncated };
	} catch (error) {
		if (signal?.aborted) throw error;
		if (error instanceof BrowserSkillError) return { skipped: error.skip };
		return {
			skipped: {
				reason: "render_failed",
				message: "the browser read failed",
				detail: error instanceof Error ? error.message : String(error),
			},
		};
	}
}

function renderNotice(
	rendered: boolean,
	rendererName: string,
	skipped: WebfetchBrowserSkip | undefined,
): string | undefined {
	if (rendered) {
		return `[The static HTML was an empty app shell, so this page was read in ${rendererName}, in an incognito window without your cookies.]`;
	}
	if (skipped === undefined) return undefined;
	const detail = skipped.detail === undefined ? "" : ` (${skipped.detail})`;
	return `[The static HTML looks like an empty app shell that needs JavaScript; ${skipped.reason}: ${skipped.message}${detail}.]`;
}

interface SignedInOutcome {
	readonly page?: RenderedPage;
	readonly browser?: ConnectedBrowser;
	readonly skipped?: WebfetchBrowserSkip;
}

/** Reads a listed host in a normal session of the user's browser; any failure falls back to the anonymous read. */
async function readSignedIn(
	renderer: PageRenderer,
	url: string,
	settings: SignedInBrowserSettings,
	timeoutMs: number,
	signal: AbortSignal | undefined,
): Promise<SignedInOutcome> {
	try {
		const { page, browser } = await renderer.render(url, {
			mode: "signed-in",
			timeoutMs,
			...(settings.browser === undefined ? {} : { browser: settings.browser }),
			...(signal === undefined ? {} : { signal }),
		});
		if (isSignedInHost(page.url, settings.hosts)) return { page, browser };
		const host = URL.canParse(page.url) ? new URL(page.url).host : page.url;
		return {
			skipped: {
				reason: "host_not_allowed",
				message: "the signed-in read ended on a host outside the list, so it was discarded",
				detail: `${host} is not in ${SIGNED_IN_HOSTS_SETTING}`,
			},
		};
	} catch (error) {
		if (signal?.aborted) throw error;
		if (error instanceof BrowserSkillError) return { skipped: error.skip };
		return {
			skipped: {
				reason: "render_failed",
				message: "the browser read failed",
				detail: error instanceof Error ? error.message : String(error),
			},
		};
	}
}

function pageAsFetchResult(page: RenderedPage, html: string) {
	const body = new TextEncoder().encode(html);
	return {
		url: page.url,
		status: 200,
		statusText: "OK",
		contentType: "text/html",
		bytes: body.length,
		body,
		truncated: page.truncated,
	};
}

function signedInNotice(
	read: boolean,
	rendererName: string,
	skipped: WebfetchBrowserSkip | undefined,
): string | undefined {
	if (read) return `[Read through ${rendererName} with your signed-in session, because you listed this host.]`;
	if (skipped === undefined) return undefined;
	const detail = skipped.detail === undefined ? "" : ` (${skipped.detail})`;
	return `[This host is listed for signed-in reads, but it was read anonymously; ${skipped.reason}: ${skipped.message}${detail}.]`;
}

function parseWebfetchFormat(value: unknown): WebfetchFormat {
	if (value === undefined) return "markdown";
	for (const format of WEBFETCH_FORMATS) {
		if (value === format) return format;
	}
	return "markdown";
}

/** Byte ceiling for the text handed to the model, mirroring senpi's read-tool output cap. */
export const DEFAULT_OUTPUT_MAX_BYTES = 50 * 1024;

export interface WebfetchOutputCap {
	/** Model-facing body after the output cap. */
	text: string;
	/** Separate model-only continuation notice when truncated. */
	notice?: string;
	/** Whether the text was capped below the full converted size. */
	truncated: boolean;
	/** Byte length of {@link WebfetchOutputCap.text} excluding the appended notice. */
	outputBytes: number;
	/** Byte length of the full converted text before capping. */
	totalBytes: number;
}

/**
 * Bound the text handed to the model so a single fetch cannot flood the context
 * window and force an unwanted compaction. Keeps whole leading lines until the
 * byte ceiling is hit; when the first line alone exceeds the ceiling (minified
 * JSON, single-line payloads) it falls back to a UTF-8-safe byte prefix so the
 * head is preserved instead of dropped.
 */
export function capWebfetchOutput(text: string): WebfetchOutputCap {
	const totalBytes = Buffer.byteLength(text, "utf-8");
	if (totalBytes <= DEFAULT_OUTPUT_MAX_BYTES) {
		return { text, truncated: false, outputBytes: totalBytes, totalBytes };
	}

	const head = takeHeadBytes(text, DEFAULT_OUTPUT_MAX_BYTES);
	const outputBytes = Buffer.byteLength(head, "utf-8");
	const notice = `[Output truncated: ${formatByteSize(outputBytes)} of ${formatByteSize(
		totalBytes,
	)} shown (${formatByteSize(DEFAULT_OUTPUT_MAX_BYTES)} limit). Re-fetch a more specific URL or use web_search for targeted content.]`;
	return { text: head, notice, truncated: true, outputBytes, totalBytes };
}

/** Keep whole leading lines within the byte ceiling; fall back to a UTF-8-safe byte prefix for one oversized line. */
function takeHeadBytes(text: string, maxBytes: number): string {
	const lines: string[] = [];
	let usedBytes = 0;
	let start = 0;
	while (start <= text.length) {
		const newlineIndex = text.indexOf("\n", start);
		const line = newlineIndex === -1 ? text.slice(start) : text.slice(start, newlineIndex);
		const lineBytes = Buffer.byteLength(line, "utf-8") + (lines.length > 0 ? 1 : 0);
		if (usedBytes + lineBytes > maxBytes) break;
		lines.push(line);
		usedBytes += lineBytes;
		if (newlineIndex === -1) break;
		start = newlineIndex + 1;
	}
	return lines.length === 0 ? sliceUtf8Head(text, maxBytes) : lines.join("\n");
}

/** Slice the first {@link maxBytes} bytes of a UTF-8 string without leaving a split code point. */
function sliceUtf8Head(value: string, maxBytes: number): string {
	const buffer = Buffer.from(value, "utf-8");
	if (buffer.length <= maxBytes) return value;
	const decoded = new TextDecoder("utf-8").decode(buffer.subarray(0, maxBytes));
	// A trailing partial code point decodes to U+FFFD; drop it so no split byte remains.
	return decoded.endsWith("\uFFFD") ? decoded.slice(0, -1) : decoded;
}

/** Human-readable byte size (B / KB / MB). */
function formatByteSize(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
