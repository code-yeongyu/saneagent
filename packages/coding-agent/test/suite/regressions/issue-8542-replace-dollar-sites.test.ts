import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportFromFile } from "../../../src/core/export-html/index.ts";
import { expandMcpResourceMentions } from "../../../src/core/extensions/builtin/mcp/resources.ts";
import { truncateRule } from "../../../src/core/extensions/builtin/rules/rules/truncator.ts";

// senpi#8542: `String.prototype.replace` with a string value expands `$&`, `$'`, `` $` `` and `$$`. Every site
// that inserts text it does not author (a resource body, a file path, a vendored bundle) must insert it literally.
const DOLLAR_TEXT = "a $& b $' c $` d $$ e";

describe("senpi#8542: dynamic text is inserted literally", () => {
	const roots: string[] = [];
	afterEach(() => {
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	it("keeps an MCP resource body with $-sequences intact inside its mcp-resource block", async () => {
		const client = {
			readResource: async ({ uri }: { uri: string }) => ({ contents: [{ uri, text: DOLLAR_TEXT }] }),
		};
		const server = { server: "fx", connection: { state: "connected", client, admitRequest: async () => {} } };
		const expansion = await Reflect.apply(expandMcpResourceMentions, undefined, [
			"before @mcp:fx/fixture://one after",
			() => [server],
		]);
		expect(expansion.text).toBe(
			`before <mcp-resource server="fx" uri="fixture://one">\n${DOLLAR_TEXT}\n</mcp-resource> after`,
		);
	});

	it("names a rule path with $-sequences literally in the truncation notice", () => {
		const relativePath = `rules/${DOLLAR_TEXT}.md`;
		const result = truncateRule("x".repeat(500), { maxChars: 200, relativePath });
		expect(result.body).toContain(`Read full rule: ${relativePath}]`);
	});

	it("inlines the vendored highlight.js and the viewer script byte-for-byte", async () => {
		const root = mkdtempSync(join(tmpdir(), "senpi-8542-"));
		roots.push(root);
		const input = join(root, "session.jsonl");
		copyFileSync(new URL("../../fixtures/before-compaction.jsonl", import.meta.url), input);
		const html = readFileSync(await exportFromFile(input, join(root, "out.html")), "utf8");
		const asset = (path: string) =>
			readFileSync(new URL(`../../../src/core/export-html/${path}`, import.meta.url), "utf8");
		expect(html).toContain(asset("vendor/highlight.min.js"));
		expect(html).toContain(asset("template.js"));
	});
});
