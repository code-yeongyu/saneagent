import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ServerConnection } from "../../../src/core/extensions/builtin/mcp/connection.ts";
import { getMcpService } from "../../../src/core/extensions/builtin/mcp/service.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { awaitMcpConnected, stdioServer, writeProjectConfig } from "../../mcp/fixtures/service-lifecycle.ts";
import { emptyRepo, type Folder } from "./project-trust-scope-support.ts";

const execFileAsync = promisify(execFile);
const saveDoNotTrustScript = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "save-do-not-trust.ts");

/** Saves "Do not trust" for the folder from a process of its own, as another session or the CLI writes the store. */
export async function saveDoNotTrustFromAnotherProcess(folder: Folder): Promise<void> {
	await execFileAsync(process.execPath, [saveDoNotTrustScript, folder.agentDir, folder.cwd]);
}

/** A project MCP server connected for a folder the session trusts, every request it receives logged. */
export async function connectedProjectServer(extraArgs: readonly string[] = []): Promise<{
	folder: Folder;
	settings: SettingsManager;
	connection: ServerConnection;
	sent: (method: string) => Promise<number>;
}> {
	const folder = emptyRepo();
	const requests = join(folder.scratch, "requests.jsonl");
	writeProjectConfig(folder.cwd, {
		fx: { ...stdioServer(["--request-log", requests, ...extraArgs]), exposure: "direct" },
	});
	// Opened like a session's gate: the opener read nothing saved for the folder and trusted it.
	const settings = SettingsManager.create(folder.cwd, folder.agentDir, {
		projectTrusted: true,
		projectTrustBasis: null,
	});
	const service = getMcpService();
	await service.attachSession(
		{ type: "session_start", reason: "startup" },
		{
			cwd: folder.cwd,
			isProjectTrusted: () => settings.isProjectTrusted(),
			refreshProjectTrust: () => settings.refreshProjectTrust(),
		},
		undefined,
		{ agentDir: folder.agentDir, projectTrusted: true },
	);
	await awaitMcpConnected(service, "fx");
	const connection = service.getConnection("fx");
	if (connection === undefined) throw new Error("fx has no connection");
	const sent = async (method: string) => {
		const log = await readFile(requests, "utf8").catch(() => "");
		return log
			.split("\n")
			.filter((line) => line.length > 0)
			.filter((line) => (JSON.parse(line) as { method: string }).method === method).length;
	};
	return { folder, settings, connection, sent };
}

export function refusalOutcome(error: unknown): string {
	return String(error).includes("not trusted") ? "refused" : `failed otherwise: ${String(error)}`;
}
