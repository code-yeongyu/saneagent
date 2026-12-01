import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { createCliRuntimeFactory } from "../../../src/main.ts";
import { SessionCommandRouter } from "../../../src/modes/rpc/session-command-router.ts";
import { SessionEventWriter } from "../../../src/modes/rpc/session-event-writer.ts";
import { RpcSessionRegistry } from "../../../src/modes/rpc/session-registry.ts";

interface OpenReply {
	readonly success: boolean;
	readonly data: {
		readonly sessionId: string;
		readonly durableSessionId?: string;
		readonly state: { readonly sessionId: string; readonly sessionFile?: string };
	};
}

const isOpenReply = (value: unknown): value is OpenReply =>
	typeof value === "object" && value !== null && Reflect.get(value, "command") === "open_session";

// omo#13600: a remote caller (the relay forwards this reply verbatim) addresses a session later by its durable id,
// the id a wake takes and the one session_opened and list_sessions carry as `durableSessionId`. The open reply named
// only the host-local routing id (`rpc-N`) under that key, so a caller had to know that `state.sessionId` is the
// durable id. The reply now carries `durableSessionId` beside the routing id, and it is the id in the session file's name.
it("open_session's reply names the session's durable id, the one its file name carries", async () => {
	const scratch = await mkdtemp(join(tmpdir(), "senpi-open-durable-"));
	const cwd = join(scratch, "cwd");
	const agentDir = join(scratch, "agent");
	await mkdir(cwd);
	await mkdir(agentDir);
	const parsed = parseArgs([
		"--mode",
		"rpc",
		"--multi-session",
		"--no-extensions",
		"--no-skills",
		"--no-context-files",
	]);
	const registry = new RpcSessionRegistry({
		agentDir,
		createRuntime: createCliRuntimeFactory({ parsed, cwd, agentDir, appMode: "rpc" }),
		closeGraceMs: 1000,
	});
	const replies: OpenReply[] = [];
	const writer = new SessionEventWriter((line) => {
		const record: unknown = JSON.parse(line);
		if (isOpenReply(record)) replies.push(record);
	});
	const router = new SessionCommandRouter(registry, writer, { cwd });
	try {
		expect(await router.handle({ type: "open_session", cwd })).toBeUndefined();
		await writer.flush();
		const [reply] = replies;
		expect(reply?.success).toBe(true);
		const data = reply?.data;
		expect(data?.sessionId).toMatch(/^rpc-/);
		expect(data?.durableSessionId).toBe(data?.state.sessionId);
		expect(data?.durableSessionId).not.toBe(data?.sessionId);

		expect(basename(String(data?.state.sessionFile))).toMatch(new RegExp(`_${data?.durableSessionId}\\.jsonl$`));
	} finally {
		await router.dispose();
		await rm(scratch, { recursive: true, force: true });
	}
}, 300_000);
