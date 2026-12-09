import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../../src/cli/args.ts";
import { CONFIG_DIR_NAME } from "../../src/config.ts";
import { createCliRuntimeFactory } from "../../src/main.ts";
import { createHostCore } from "../../src/modes/rpc/multi-session-host.ts";
import { SessionEventWriter } from "../../src/modes/rpc/session-event-writer.ts";
import { ProjectTrustStore } from "../../src/core/trust-manager.ts";

type WireRecord = Record<string, unknown>;

const LEAN_ARGS = ["--mode", "rpc", "--multi-session", "--no-extensions", "--no-context-files"];
const hosts: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const dispose of hosts.splice(0)) await dispose();
	vi.unstubAllEnvs();
});

async function startCleanHost(extraArgs: string[] = []) {
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "trust-clean-folder-")));
	const cwd = join(scratch, "project");
	const agentDir = join(scratch, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" }));
	for (const name of ["SENPI_CODING_AGENT_DIR", "OMO_CODING_AGENT_DIR"]) vi.stubEnv(name, agentDir);
	for (const name of ["OMO_RPC_SOCKET_PATH", "OMO_RPC_SOCKET", "SENPI_RPC_SOCKET", "PI_RPC_SOCKET"])
		vi.stubEnv(name, undefined);
	const faux = fauxProvider({ models: [{ id: "faux-1", reasoning: false, contextWindow: 128_000 }] });
	const writer = new SessionEventWriter(() => {});
	const answers = new Map<string, (record: WireRecord) => void>();
	writer.registerConnection("client", {
		writeRaw: (line) => {
			const record = JSON.parse(line) as WireRecord;
			if (record.type === "response" && typeof record.id === "string") answers.get(record.id)?.(record);
		},
		waitForBackpressure: async () => {},
	});
	const core = createHostCore(
		{
			agentDir,
			cwd,
			createRuntime: createCliRuntimeFactory(
				{ parsed: parseArgs([...LEAN_ARGS, ...extraArgs]), cwd, agentDir, appMode: "rpc" },
				{ extensionFactories: [(pi) => pi.registerProvider(faux.provider)] },
			),
		},
		writer,
		[],
	);
	let serial = 0;
	const send = async (command: WireRecord): Promise<WireRecord> => {
		const id = `clean-${++serial}`;
		const answer = Promise.withResolvers<WireRecord>();
		answers.set(id, answer.resolve);
		await writer.withConnection("client", () => core.handle(JSON.stringify({ ...command, id })));
		return answer.promise;
	};
	hosts.push(async () => {
		await core.router.dispose();
		writer.unregisterConnection("client");
		rmSync(scratch, { recursive: true, force: true });
	});
	const sessionId = ((await send({ type: "open_session" })).data as { sessionId: string }).sessionId;
	const state = async () => (await send({ type: "get_state", sessionId })).data as Record<string, unknown>;
	return { agentDir, cwd, send, sessionId, state };
}

describe("a folder with nothing gated reads nothing and writes no gated content", () => {
	it("T1/T6: effectiveProjectTrust reports the basis on each entry path", async () => {
		const clean = await startCleanHost();
		expect((await clean.state()).effectiveProjectTrust).toEqual({ trusted: false, basis: "vacuous" });
		const approved = await startCleanHost(["--approve"]);
		expect((await approved.state()).effectiveProjectTrust).toEqual({ trusted: true, basis: "decided" });
		const refused = await startCleanHost(["--no-approve"]);
		expect((await refused.state()).effectiveProjectTrust).toEqual({ trusted: false, basis: "untrusted" });
	});

	it("T3: set_project_setting is refused in a clean folder and creates no settings file", async () => {
		const host = await startCleanHost();
		const reply = await host.send({
			type: "set_project_setting",
			sessionId: host.sessionId,
			key: "packages",
			value: ["../tools/x"],
		});
		expect(reply.success).toBe(false);
		expect(existsSync(join(host.cwd, CONFIG_DIR_NAME, "settings.json"))).toBe(false);
	});

	it("T3/K4: write_project_file keeps instruction and rule files writable on a vacuous basis", async () => {
		const host = await startCleanHost();
		for (const path of ["AGENTS.md", ".omo/rules/style.md"]) {
			const reply = await host.send({
				type: "write_project_file",
				sessionId: host.sessionId,
				path,
				content: "# rules\n",
				ifEtag: null,
			});
			expect({ path, success: reply.success }).toEqual({ path, success: true });
			expect(existsSync(join(host.cwd, path))).toBe(true);
		}
	});

	it("N3: write_project_file refuses trust-gated content on a vacuous basis", async () => {
		const host = await startCleanHost();
		for (const path of [
			`${CONFIG_DIR_NAME}/settings.json`,
			`${CONFIG_DIR_NAME}/extensions/x.ts`,
			".agents/skills/x/SKILL.md",
			".omo/rules/sub/.pi/SYSTEM.md",
		]) {
			const reply = await host.send({
				type: "write_project_file",
				sessionId: host.sessionId,
				path,
				content: "{}\n",
				ifEtag: null,
			});
			expect({ path, success: reply.success }).toEqual({ path, success: false });
			expect(existsSync(join(host.cwd, path))).toBe(false);
		}
	});

	it("a Do not trust saved after the open ends a vacuous trust: no instruction file is written", async () => {
		const host = await startCleanHost();
		await new ProjectTrustStore(host.agentDir).set(host.cwd, false);
		const trust = (await host.state()).effectiveProjectTrust;
		const reply = await host.send({
			type: "write_project_file",
			sessionId: host.sessionId,
			path: "AGENTS.md",
			content: "# rules\n",
			ifEtag: null,
		});
		expect({ trust, success: reply.success, written: existsSync(join(host.cwd, "AGENTS.md")) }).toEqual({
			trust: { trusted: false, basis: "untrusted" },
			success: false,
			written: false,
		});
	});

	it("N3: an untrusted (refused) folder gets no instruction file either", async () => {
		const host = await startCleanHost(["--no-approve"]);
		const reply = await host.send({
			type: "write_project_file",
			sessionId: host.sessionId,
			path: "AGENTS.md",
			content: "# rules\n",
			ifEtag: null,
		});
		expect(reply.success).toBe(false);
		expect(existsSync(join(host.cwd, "AGENTS.md"))).toBe(false);
	});
});
