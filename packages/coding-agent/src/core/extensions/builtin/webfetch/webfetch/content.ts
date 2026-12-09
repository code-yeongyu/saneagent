import { Readability } from "@mozilla/readability";
import TurndownService from "turndown/lib/turndown.browser.es.js";
import { applyWebDocumentUrl, normalizeWebUrls, parseWebDocument } from "./parse-web-document.ts";

interface ReadableArticle {
	readonly title: string;
	readonly root: HTMLElement;
	readonly hasHeading: boolean;
}

const BLOCK_BREAK_SELECTOR =
	"address, article, aside, blockquote, dd, div, dl, dt, figcaption, figure, footer, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, table, tbody, tfoot, thead, tr, ul";
const CELL_BREAK_SELECTOR = "td, th";
const WHITESPACE = /[\t\f\v \u00a0]+/g;
const NEWLINE_RUN = /\n{3,}/g;
const MIN_EXPLICIT_ARTICLE_TEXT_LENGTH = 30;
// Below this much visible body text, a page that runs scripts is treated as an unrendered app shell.
const APP_SHELL_MAX_TEXT_LENGTH = 200;
const EXECUTABLE_SCRIPT_TYPES = new Set(["", "module", "text/javascript", "application/javascript"]);
// What a framework mounts into, and what a static page shows without any script (senpi#6048).
const MOUNT_POINT_SELECTOR = "#root, #app, #__next, #__nuxt, #svelte, [data-reactroot], [ng-version], [ng-app]";
const STATIC_CONTENT_SELECTOR = "img, picture, video, audio, iframe, object, embed";
const EXPLICIT_ARTICLE_SELECTORS = [
	".article_view",
	".tt_article_useless_p_margin",
	".entry-content",
	".contents_style",
	".post-content",
	".article-content",
	".content-article",
	"#content .contents_style",
];
const TITLE_SELECTORS = [".tit_post", ".entry-title", ".post-title", ".article-title", "h1"];
const ARTICLE_NOISE_SELECTOR = [
	"script",
	"style",
	"noscript",
	"iframe",
	"object",
	"embed",
	"meta",
	"link",
	"nav",
	"aside",
	"footer",
	".another_category",
	".area_related",
	".related",
	".revenue_unit_wrap",
	".adsbygoogle",
	".container_postbtn",
	".postbtn_like",
	".comments",
	".comment",
	".tagTrail",
	".sidebar",
].join(", ");

const turndownService = new TurndownService({
	headingStyle: "atx",
	hr: "---",
	bulletListMarker: "-",
	codeBlockStyle: "fenced",
	emDelimiter: "*",
});
turndownService.remove(["script", "style", "noscript", "iframe", "object", "embed", "meta", "link"]);

/**
 * Converts fetched HTML and says whether it is an app shell, from one parse (senpi#6048). The shell check reads the
 * untouched document first, because the markdown conversion rewrites URLs in place. Tests pass `parse` to count parses.
 */
export function convertHtml(
	html: string,
	url: string,
	format: "markdown" | "text",
	parse: (html: string, url: string) => Document = parseWebDocument,
): { readonly text: string; readonly appShell: boolean } {
	const document = parse(html, url);
	const appShell = isAppShell(document);
	return { text: format === "markdown" ? documentToMarkdown(document) : documentToText(document), appShell };
}

export function htmlToMarkdown(html: string, url: string): string {
	return documentToMarkdown(parseWebDocument(html, url));
}

export function htmlToText(html: string, url: string): string {
	return documentToText(parseWebDocument(html, url));
}

function documentToMarkdown(untouchedDocument: Document): string {
	const article = extractReadableArticle(untouchedDocument);
	const root = article?.root ?? untouchedDocument.body;
	normalizeWebUrls(root, untouchedDocument);
	const markdown = normalizeMarkdown(turndownService.turndown(root));
	if (!article) return markdown;
	if (!article.title || article.hasHeading || markdown.startsWith(`# ${article.title}`)) return markdown;
	return `# ${article.title}\n\n${markdown}`.trim();
}

function documentToText(untouchedDocument: Document): string {
	const article = extractReadableArticle(untouchedDocument);
	if (article) {
		const body = htmlFragmentToPlainText(article.root);
		if (!article.title || article.hasHeading) return body;
		if (body.startsWith(article.title)) return body;
		return `${article.title}\n\n${body}`.trim();
	}

	return htmlFragmentToPlainText(untouchedDocument.body);
}

/**
 * Removes every script element from rendered HTML. A page read through the user's browser has already
 * run its scripts, and inline bootstrap state (`window.__INITIAL_STATE__`) is where session tokens and
 * CSRF secrets sit; this drops that carrier before the rendered page is converted to markdown or text.
 */
export function stripScripts(html: string, url: string): string {
	const document = parseWebDocument(html, url);
	for (const script of document.querySelectorAll("script")) script.remove();
	return `<!doctype html>\n${document.documentElement.outerHTML}`;
}

/**
 * Whether static HTML is a client-rendered app shell: it runs scripts, shows almost no text before they run, and
 * carries a shell signal: a framework mount point, a noscript notice, or nothing visible at all. A short page that
 * redirects (`meta refresh`), shows media, or shows its own text beside a tracking script is static (senpi#6048).
 * A mount point or noscript notice outranks media (a shell's loading logo); the notice is looked up across the whole
 * document because the parser moves a leading body `noscript` into the head.
 * Such a shell needs a rendered read.
 */
export function looksLikeAppShell(html: string, url: string): boolean {
	return isAppShell(parseWebDocument(html, url));
}

function isAppShell(document: Document): boolean {
	const runsScripts = Array.from(document.querySelectorAll("script")).some((script) =>
		EXECUTABLE_SCRIPT_TYPES.has((script.getAttribute("type") ?? "").trim().toLowerCase()),
	);
	if (!runsScripts) return false;
	if (document.querySelector('meta[http-equiv="refresh" i]')) return false;
	const body = document.importNode(document.body, true);
	for (const element of body.querySelectorAll("script, style, noscript, template, svg")) element.remove();
	const text = normalizePlainText(body.textContent ?? "");
	if (text.length >= APP_SHELL_MAX_TEXT_LENGTH) return false;
	if (document.querySelector("noscript") || body.querySelector(MOUNT_POINT_SELECTOR)) return true;
	return text.length === 0 && !body.querySelector(STATIC_CONTENT_SELECTOR);
}

function htmlFragmentToPlainText(root: HTMLElement): string {
	const document = root.ownerDocument;
	const clonedRoot = document.importNode(root, true);
	for (const element of clonedRoot.querySelectorAll("script, style, noscript, iframe, object, embed, meta, link")) {
		element.remove();
	}
	for (const element of clonedRoot.querySelectorAll("br")) {
		element.replaceWith(document.createTextNode("\n"));
	}
	for (const element of clonedRoot.querySelectorAll(CELL_BREAK_SELECTOR)) {
		element.after(document.createTextNode("\n"));
	}
	for (const element of clonedRoot.querySelectorAll(BLOCK_BREAK_SELECTOR)) {
		element.before(document.createTextNode("\n"));
		element.after(document.createTextNode("\n"));
	}
	return normalizePlainText(clonedRoot.textContent ?? "");
}

function extractReadableArticle(untouchedDocument: Document): ReadableArticle | undefined {
	for (const selector of EXPLICIT_ARTICLE_SELECTORS) {
		const candidate = untouchedDocument.querySelector<HTMLElement>(selector);
		if (!candidate) continue;
		const root = untouchedDocument.importNode(candidate, true);
		for (const noisyElement of root.querySelectorAll(ARTICLE_NOISE_SELECTOR)) noisyElement.remove();
		if (normalizePlainText(root.textContent ?? "").length < MIN_EXPLICIT_ARTICLE_TEXT_LENGTH) continue;
		return {
			title: selectPreferredTitle(untouchedDocument, untouchedDocument.title),
			root,
			hasHeading: root.querySelector("h1, h2, h3, h4, h5, h6") !== null,
		};
	}

	const document = applyWebDocumentUrl(untouchedDocument.importNode(untouchedDocument, true), untouchedDocument.URL);
	const article = new Readability(document, {
		charThreshold: 80,
		keepClasses: false,
		serializer: (element) => element,
	}).parse();
	if (!article?.content || !article.textContent) return undefined;
	const root = document.createElement("div");
	root.appendChild(article.content);
	return {
		title: selectPreferredTitle(document, article.title ?? ""),
		root,
		hasHeading: root.querySelector("h1, h2, h3, h4, h5, h6") !== null,
	};
}

function selectPreferredTitle(document: Document, fallback: string): string {
	for (const selector of TITLE_SELECTORS) {
		const title = normalizePlainText(document.querySelector(selector)?.textContent ?? "");
		if (title) return title;
	}
	return normalizePlainText(fallback);
}

function normalizePlainText(text: string): string {
	return text
		.replace(WHITESPACE, " ")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n[ \t]+/g, "\n")
		.replace(NEWLINE_RUN, "\n\n")
		.trim();
}

function normalizeMarkdown(markdown: string): string {
	return markdown
		.replace(/\r\n?/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n[ \t]+/g, "\n")
		.replace(NEWLINE_RUN, "\n\n")
		.trim();
}
