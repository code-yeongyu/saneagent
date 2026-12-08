import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PageRenderer } from "../../../src/core/extensions/builtin/webfetch/webfetch/browser-skill.ts";
import { createWebfetchTool, webfetch } from "../../../src/core/extensions/builtin/webfetch/webfetch/tool.ts";
import type { ExtensionToolContext } from "../../../src/core/extensions/types.ts";

const CHALLENGE =
	'<!doctype html><html><head><title>Just a moment...</title></head><body><main><h1>Just a moment...</h1><p>Checking your browser before accessing the source.</p><div class="cf-challenge">Verify you are human</div></main></body></html>';
const ARTICLE = `<!doctype html><html><head><title>How CAPTCHAs work</title></head><body><article><h1>How CAPTCHAs work</h1>${"<p>A CAPTCHA asks you to verify you are human, for example with a g-recaptcha widget, before a form is accepted. Sites use them against automated sign-ups.</p>".repeat(30)}</article></body></html>`;

// Ordinary short HTTP 200 pages that carry a challenge vendor's passive script or a form CAPTCHA widget (senpi#7359
// review): none of them is an interstitial.
const PASSIVE_CLOUDFLARE = `<!doctype html><html><head><title>Status</title><script>(function(){var s=document.createElement('script');s.src='/cdn-cgi/challenge-platform/scripts/jsd/main.js';document.head.appendChild(s)})()</script></head><body><h1>All systems operational</h1><p>Every service answered its last health check.</p></body></html>`;
const PASSIVE_DATADOME = `<!doctype html><html><head><title>Pricing</title><script src="https://js.datadome.co/tags.js" async></script></head><body><h1>Pricing</h1><p>The team plan costs ten dollars a seat each month.</p></body></html>`;
const LOGIN_FORM = `<!doctype html><html><head><title>Sign in</title></head><body><h1>Sign in to your account</h1><form><input name="email"><div class="g-recaptcha" data-sitekey="site"></div><div class="h-captcha" data-sitekey="site"></div><button>Sign in</button></form></body></html>`;
const APP_SHELL = `<!doctype html><html><head><title>Board</title><script type="module" src="/assets/index.js"></script></head><body><noscript>You need to enable JavaScript to run this app.</noscript><div id="root"></div></body></html>`;

const servers: Server[] = [];
const context = {} as ExtensionToolContext;
const previousBrowserSetting = process.env.PI_WEBFETCH_BROWSER;

beforeEach(() => {
	process.env.PI_WEBFETCH_BROWSER = "0";
});

afterEach(async () => {
	if (previousBrowserSetting === undefined) delete process.env.PI_WEBFETCH_BROWSER;
	else process.env.PI_WEBFETCH_BROWSER = previousBrowserSetting;
	await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function serve(status: number, body: string, contentType = "text/html"): Promise<string> {
	const server = createServer((_request, response) => {
		response.writeHead(status, { "content-type": contentType });
		response.end(body);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	servers.push(server);
	const address = server.address();
	if (typeof address !== "object" || address === null) throw new Error("Expected a TCP address");
	return `http://127.0.0.1:${address.port}/source`;
}

function fetchAs(url: string, format: "markdown" | "text" | "html") {
	return webfetch.execute("tool", { url, format, timeout: 5 }, undefined, undefined, context);
}

describe("webfetch reports sources it could not read (senpi#4177)", () => {
	it.each([
		{ status: 403, format: "markdown", reason: "HTTP 403, bot challenge" },
		{ status: 429, format: "text", reason: "HTTP 429, bot challenge" },
		{ status: 200, format: "html", reason: "HTTP 200, bot challenge" },
	] as const)("fails an HTTP $status challenge in $format as a failed source", async ({ status, format, reason }) => {
		const url = await serve(status, CHALLENGE);

		const failure = fetchAs(url, format);

		await expect(failure).rejects.toThrow(`Failed source: ${url} was not retrieved: ${reason}.`);
		await expect(failure).rejects.toThrow("not source content");
	});

	it("fails a plain HTTP 403 without a challenge as denied", async () => {
		const url = await serve(403, "Forbidden", "text/plain");

		await expect(fetchAs(url, "text")).rejects.toThrow(
			`Failed source: ${url} was not retrieved: HTTP 403, access denied.`,
		);
	});

	it("fails an empty HTTP 200 response as unreadable", async () => {
		const url = await serve(200, "", "text/plain");

		await expect(fetchAs(url, "text")).rejects.toThrow(
			`Failed source: ${url} was not retrieved: HTTP 200, no readable content.`,
		);
	});

	it.each([
		["Cloudflare's passive detection script", PASSIVE_CLOUDFLARE, "All systems operational"],
		["DataDome's passive tag", PASSIVE_DATADOME, "ten dollars a seat"],
		["a form CAPTCHA widget", LOGIN_FORM, "Sign in to your account"],
	])("returns a short HTTP 200 page with %s as source content", async (_label, body, expected) => {
		const url = await serve(200, body);

		const result = await fetchAs(url, "markdown");

		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining(expected) });
	});

	it("still fails a refused response whose only challenge sign is DataDome's tag", async () => {
		const url = await serve(403, PASSIVE_DATADOME);

		await expect(fetchAs(url, "markdown")).rejects.toThrow(
			`Failed source: ${url} was not retrieved: HTTP 403, bot challenge.`,
		);
	});

	it("returns an ordinary article about CAPTCHAs as source content", async () => {
		const url = await serve(200, ARTICLE);

		const result = await fetchAs(url, "markdown");

		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("# How CAPTCHAs work") });
	});
});

describe("webfetch browser reads of failed sources (senpi#7359 review)", () => {
	function rendererReturning(html: string): { renderer: PageRenderer; renders: string[] } {
		const renders: string[] = [];
		const renderer: PageRenderer = {
			name: "Test Browser",
			render: async (url) => {
				renders.push(url);
				return {
					page: { url, html, truncated: false },
					browser: { instanceId: "b1", browserName: "chrome", label: "Test Browser" },
				};
			},
		};
		return { renderer, renders };
	}

	function fetchWith(renderer: PageRenderer, url: string) {
		const tool = createWebfetchTool({ renderer, signedInSettings: () => ({ hosts: [] }) });
		return tool.execute("tool", { url, format: "markdown", timeout: 5 }, undefined, undefined, context);
	}

	beforeEach(() => {
		process.env.PI_WEBFETCH_BROWSER = "1";
	});

	it("fails a refused app-shell response without opening a browser for it", async () => {
		const url = await serve(403, APP_SHELL);
		const { renderer, renders } = rendererReturning(ARTICLE);

		await expect(fetchWith(renderer, url)).rejects.toThrow(
			`Failed source: ${url} was not retrieved: HTTP 403, access denied.`,
		);
		expect(renders).toEqual([]);
	});

	it("fails an app shell whose page in the browser is a bot challenge", async () => {
		const url = await serve(200, APP_SHELL);
		const { renderer, renders } = rendererReturning(CHALLENGE);

		await expect(fetchWith(renderer, url)).rejects.toThrow(
			`Failed source: ${url} was not retrieved: HTTP 200, bot challenge.`,
		);
		expect(renders).toEqual([url]);
	});
});
