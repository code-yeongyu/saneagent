import { watch } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { normalizeServer } from "../../../src/core/extensions/builtin/mcp/config.ts";
import type { McpServerConfig } from "../../../src/core/extensions/builtin/mcp/config-schema.ts";
import { ServerConnection } from "../../../src/core/extensions/builtin/mcp/connection.ts";
import { createMcpLogger } from "../../../src/core/extensions/builtin/mcp/log.ts";
import { stdioFixtureCommand } from "./spawn-fixture.ts";

export interface FixtureRequestLine {
	readonly method: string;
	readonly clientInfo?: unknown;
}

/** Owns the temp roots, connections and servers of one era test; `cleanup()` releases them in reverse order. */
export class EraHarness {
	readonly #cleanups: Array<() => Promise<unknown>> = [];

	async root(slug: string): Promise<string> {
		const root = await mkdtemp(join(tmpdir(), `senpi-mcp-era-${slug}-`));
		this.#cleanups.push(() => rm(root, { recursive: true, force: true }));
		return root;
	}

	track(cleanup: () => Promise<unknown>): void {
		this.#cleanups.push(cleanup);
	}

	connection(name: string, root: string, config: Partial<McpServerConfig> & Pick<McpServerConfig, "type">) {
		const connection = new ServerConnection({
			config: { ...normalizeServer({ type: config.type, command: "unused", url: "http://unused" }), ...config },
			logger: createMcpLogger(name, { logDir: root }),
			serverName: name,
		});
		this.#cleanups.push(() => connection.dispose());
		return connection;
	}

	stdio(name: string, root: string, fixtureArgs: string[], config: Partial<McpServerConfig> = {}) {
		const fixture = stdioFixtureCommand();
		return this.connection(name, root, {
			...config,
			type: "stdio",
			command: fixture.command,
			args: [...fixture.args, ...fixtureArgs],
		});
	}

	async cleanup(): Promise<void> {
		for (const cleanup of this.#cleanups.splice(0).reverse()) await cleanup();
	}
}

export async function readRequestLog(file: string): Promise<FixtureRequestLine[]> {
	const raw = await readFile(file, "utf8").catch(() => "");
	return raw
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as FixtureRequestLine);
}

/** Resolves once the fixture's request log satisfies `done`; watches the file, bounded by a 10 s deadline. */
export function awaitRequestLog(
	file: string,
	done: (lines: readonly FixtureRequestLine[]) => boolean,
): Promise<FixtureRequestLine[]> {
	return new Promise((resolve, reject) => {
		const deadline = AbortSignal.timeout(10_000);
		const watcher = watch(dirname(file), { signal: deadline });
		const check = async () => {
			const lines = await readRequestLog(file);
			if (!done(lines)) return;
			watcher.close();
			resolve(lines);
		};
		watcher.on("change", () => void check());
		watcher.on("error", () => undefined);
		deadline.addEventListener("abort", () => reject(new Error(`request log condition not met: ${file}`)), {
			once: true,
		});
		void check();
	});
}

/**
 * One URL in front of two upstream MCP endpoints, switchable at run time, so a test can replace the server behind
 * a remembered origin. While `modern` is selected, `initialize` is refused like a strict 2026-07-28 server.
 */
export async function startSwitchingEndpoint(upstreams: { readonly legacy: string; readonly modern: string }) {
	let target: "legacy" | "modern" = "legacy";
	const server = createServer(async (request, response) => {
		if (request.method !== "POST") {
			response.writeHead(405).end();
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk));
		const body = Buffer.concat(chunks).toString();
		const message = JSON.parse(body) as { id?: unknown; method?: unknown };
		if (target === "modern" && message.method === "initialize") {
			response.writeHead(404, { "Content-Type": "application/json" });
			response.end(
				JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }),
			);
			return;
		}
		const headers: Record<string, string> = {};
		for (const name of ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "authorization"]) {
			const value = request.headers[name];
			if (typeof value === "string") headers[name] = value;
		}
		const upstream = await fetch(upstreams[target], { method: "POST", headers, body });
		const forwarded: Record<string, string> = {};
		for (const name of ["content-type", "mcp-session-id"]) {
			const value = upstream.headers.get(name);
			if (value !== null) forwarded[name] = value;
		}
		response.writeHead(upstream.status, forwarded);
		response.end(await upstream.text());
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("switching endpoint did not bind");
	return {
		url: `http://127.0.0.1:${address.port}/mcp`,
		select(next: "legacy" | "modern") {
			target = next;
		},
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.closeAllConnections();
				server.close((error) => (error ? reject(error) : resolve()));
			}),
	};
}
