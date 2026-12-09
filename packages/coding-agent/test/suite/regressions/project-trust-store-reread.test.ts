/**
 * The trust store is reread at every gated action, compared with what it held when the session's trust was decided:
 * a "Do not trust" saved at any moment after that point withdraws the trust, the very first instant after the session
 * opens included, while one already saved then does not (a trust given for the session over it). A reread that fails
 * leaves the project untrusted until one succeeds, and a "Do not trust" saved across the failure is still seen.
 */
import { existsSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getMcpService, resetMcpServiceForTests } from "../../../src/core/extensions/builtin/mcp/service.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { projectTrustKey } from "../../../src/core/trust-store-write-log.ts";
import { stdioServer, writeProjectConfig } from "../../mcp/fixtures/service-lifecycle.ts";
import { connectedProjectServer, saveDoNotTrustFromAnotherProcess } from "./project-mcp-trust-support.ts";
import { cleanUpAfterEach, emptyRepo, type Folder } from "./project-trust-scope-support.ts";

cleanUpAfterEach();
afterEach(async () => {
	await getMcpService().dispose("quit");
	resetMcpServiceForTests();
});

const trustFile = (folder: Folder) => join(folder.agentDir, "trust.json");

/** What another program editing trust.json leaves there: a decision for the folder, or a file that does not parse. */
function writeTrustFile(folder: Folder, content: "Trust" | "Do not trust" | "nothing" | "torn"): void {
	const decisions = {
		Trust: { [projectTrustKey(folder.cwd)]: true },
		"Do not trust": { [projectTrustKey(folder.cwd)]: false },
	};
	const text =
		content === "torn" ? '{"' + folder.cwd : JSON.stringify(content === "nothing" ? {} : decisions[content]);
	writeFileSync(trustFile(folder), text);
}

/** Connects the folder's project MCP server through the session's trust gate; reports whether it was refused. */
async function connectProjectServer(
	folder: Folder,
	settings: SettingsManager,
): Promise<{ reconnect: string; spawned: boolean }> {
	const spawns = join(folder.scratch, "spawns");
	writeProjectConfig(folder.cwd, { fx: { ...stdioServer(["--spawn-counter-file", spawns]), exposure: "direct" } });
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
	const reconnect = await service.reconnectServer("fx").then(
		() => "connected",
		() => "refused",
	);
	return { reconnect, spawned: existsSync(spawns) };
}

describe("a Do not trust saved right after the session's trust was decided withdraws it", () => {
	it("refuses the next gated action when the store is written the instant the session opens", async () => {
		const folder = emptyRepo();
		// Opened like a session's gate: the opener read nothing saved and trusted the folder.
		const settings = SettingsManager.create(folder.cwd, folder.agentDir, {
			projectTrusted: true,
			projectTrustBasis: null,
		});
		// Written by another program before the session's first look at the store can run.
		writeTrustFile(folder, "Do not trust");
		expect({ ...(await connectProjectServer(folder, settings)), trusted: settings.isProjectTrusted() }).toEqual({
			reconnect: "refused",
			spawned: false,
			trusted: false,
		});
	});

	it("refuses when the store changed between the decision's read and the session's creation", async () => {
		const folder = emptyRepo();
		// The opener read nothing saved and trusted the folder; a Do not trust landed before the manager was created.
		writeTrustFile(folder, "Do not trust");
		const settings = SettingsManager.create(folder.cwd, folder.agentDir, {
			projectTrusted: true,
			projectTrustBasis: null,
		});
		expect(await settings.refreshProjectTrust()).toBe(false);
	});

	it("withdraws a saved trust a reader without a decision was opened on, from the read that decided it", async () => {
		const folder = emptyRepo();
		writeTrustFile(folder, "Trust");
		const settings = SettingsManager.create(folder.cwd, folder.agentDir);
		const opened = settings.isProjectTrusted();
		writeTrustFile(folder, "Do not trust");
		expect({ opened, refreshed: await settings.refreshProjectTrust() }).toEqual({ opened: true, refreshed: false });
	});

	it.each([
		["none given: the first look is the basis", undefined],
		["named by the opener", false],
	] as const)(
		"keeps a session-only trust given over a Do not trust saved before the session opened (%s)",
		async (_basis, projectTrustBasis) => {
			const folder = emptyRepo();
			await saveDoNotTrustFromAnotherProcess(folder);
			const settings = SettingsManager.create(folder.cwd, folder.agentDir, {
				projectTrusted: true,
				...(projectTrustBasis === undefined ? {} : { projectTrustBasis }),
			});
			expect(await settings.refreshProjectTrust()).toBe(true);
		},
	);
});

describe("creating a settings manager reads the trust store synchronously at most once", () => {
	it("reads it once without a decision, and never with one", () => {
		const folder = emptyRepo();
		const reads = vi.spyOn(ProjectTrustStore.prototype, "getNearestEntry");
		const readsFor = (options?: Parameters<typeof SettingsManager.create>[2]): number => {
			reads.mockClear();
			SettingsManager.create(folder.cwd, folder.agentDir, options);
			return reads.mock.calls.length;
		};
		try {
			expect({
				noDecision: readsFor(),
				trusted: readsFor({ projectTrusted: true }),
				declined: readsFor({ projectTrusted: false }),
				withBasis: readsFor({ projectTrusted: true, projectTrustBasis: null }),
			}).toEqual({ noDecision: 1, trusted: 0, declined: 0, withBasis: 0 });
		} finally {
			reads.mockRestore();
		}
	});
});

describe("a trust store that cannot be read leaves the project untrusted until it can", () => {
	const ping = (connection: Awaited<ReturnType<typeof connectedProjectServer>>["connection"]) =>
		connection.client.request({ method: "ping" }, ResultSchema).then(
			() => "answered",
			() => "refused",
		);

	it("refuses while the store cannot be read, and answers again once it reads", async () => {
		const { folder, settings, connection, sent } = await connectedProjectServer();
		const before = await ping(connection);
		writeTrustFile(folder, "torn");
		const failedRead = await settings.refreshProjectTrust().then(
			() => "read",
			() => "failed",
		);
		const whileUnreadable = { cached: settings.isProjectTrusted(), ping: await ping(connection) };
		writeTrustFile(folder, "nothing");
		const afterRead = { ping: await ping(connection), cached: settings.isProjectTrusted() };
		expect({ before, failedRead, whileUnreadable, afterRead, pings: await sent("ping") }).toEqual({
			before: "answered",
			failedRead: "failed",
			whileUnreadable: { cached: false, ping: "refused" },
			afterRead: { ping: "answered", cached: true },
			pings: 2,
		});
	});

	it("withdraws the trust for a Do not trust saved across a failed read", async () => {
		const { folder, settings, connection, sent } = await connectedProjectServer();
		const before = await ping(connection);
		writeTrustFile(folder, "torn");
		const whileUnreadable = await ping(connection);
		writeTrustFile(folder, "Do not trust");
		const after = await ping(connection);
		expect({
			before,
			whileUnreadable,
			after,
			trusted: settings.isProjectTrusted(),
			pings: await sent("ping"),
		}).toEqual({ before: "answered", whileUnreadable: "refused", after: "refused", trusted: false, pings: 1 });
	});
});

describe("a Do not trust saved in this process invalidates the cached trust of the folder", () => {
	it("withdraws a decided trust at the next read, without a reload", async () => {
		const folder = emptyRepo();
		const settings = SettingsManager.create(folder.cwd, folder.agentDir, { projectTrusted: true });
		expect(settings.isProjectTrusted()).toBe(true);
		await new ProjectTrustStore(folder.agentDir).set(folder.cwd, false);
		expect(settings.isProjectTrusted()).toBe(false);
	});

	it("withdraws the trust of a folder under the one saved", async () => {
		const folder = emptyRepo();
		const settings = SettingsManager.create(folder.cwd, folder.agentDir, { projectTrusted: true });
		await new ProjectTrustStore(folder.agentDir).set(folder.scratch, false);
		expect(settings.isProjectTrusted()).toBe(false);
	});

	it.each(["through the link", "through the real folder"] as const)(
		"withdraws the trust of a folder opened through a symlink, saved %s, before any probe",
		async (savedAs) => {
			const folder = emptyRepo();
			const link = join(folder.scratch, "link");
			symlinkSync(folder.cwd, link);
			const settings = SettingsManager.create(link, folder.agentDir, { projectTrusted: true });
			await new ProjectTrustStore(folder.agentDir).set(savedAs === "through the link" ? link : folder.cwd, false);
			// A cached reader (footer, service tier) reads first; the gate's fresh read follows.
			const cachedRead = settings.isProjectTrusted();
			expect({ cachedRead, gateRead: await settings.refreshProjectTrust() }).toEqual({
				cachedRead: false,
				gateRead: false,
			});
		},
	);

	it("keeps a trust the launch named (--approve)", async () => {
		const folder = emptyRepo();
		const settings = SettingsManager.create(folder.cwd, folder.agentDir, {
			projectTrusted: true,
			projectTrustLocked: true,
		});
		await new ProjectTrustStore(folder.agentDir).set(folder.cwd, false);
		expect(settings.isProjectTrusted()).toBe(true);
	});

	it("keeps the trust when what was saved is a trust", async () => {
		const folder = emptyRepo();
		const settings = SettingsManager.create(folder.cwd, folder.agentDir, { projectTrusted: true });
		await new ProjectTrustStore(folder.agentDir).set(folder.cwd, true);
		expect(settings.isProjectTrusted()).toBe(true);
	});
});
