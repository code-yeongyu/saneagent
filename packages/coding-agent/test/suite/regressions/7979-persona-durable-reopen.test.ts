/**
 * senpi#7979: a session opened with `open_session.persona` lost its persona when its file was reopened by an open that
 * named none, and then ran with every tool. The persona and the folder it was opened in are now recorded in the
 * session file, and every open of that file runs under them or is refused. Guards the security contract of
 * `session_persona_durable` (docs/rpc.md) at the real host core.
 */
import { appendFile, readFile } from "node:fs/promises";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupPersonaHosts, GUEST_PERSONA, personaHost, personaScratch } from "./7979-persona-host-support.ts";

afterEach(cleanupPersonaHosts);

/** The record's storage name is a file-format contract (docs/rpc.md), spelled here as a reader of the file sees it. */
const SESSION_PERSONA_ENTRY_TYPE = "session-persona";

async function personaRecords(sessionPath: string): Promise<unknown[]> {
	const lines = (await readFile(sessionPath, "utf8")).split("\n").filter((line) => line.trim() !== "");
	return lines
		.map((line) => JSON.parse(line) as { type?: string; customType?: string; data?: unknown })
		.filter((entry) => entry.type === "custom" && entry.customType === SESSION_PERSONA_ENTRY_TYPE)
		.map((entry) => entry.data);
}

describe("a persona session reopened from its file (senpi#7979)", () => {
	it("records the persona and cwd at open, and a reopen naming none after unload runs under it", async () => {
		const scratch = await personaScratch();
		const host = await personaHost(scratch);
		const first = await host.open({ sessionPath: scratch.sessionPath, cwd: scratch.cwd, persona: GUEST_PERSONA });
		expect(host.activeTools(first)).toEqual(["reply_to_message"]);
		expect(await personaRecords(scratch.sessionPath)).toEqual([{ persona: GUEST_PERSONA, cwd: scratch.cwd }]);

		await host.send({ type: "unload_session", sessionId: first });
		const reopened = await host.open({ sessionPath: scratch.sessionPath });
		expect(host.activeTools(reopened)).toEqual(["reply_to_message"]);
		expect(host.cwdOf(reopened)).toBe(scratch.cwd);
		// A reopen records nothing more: the first record decides.
		expect(await personaRecords(scratch.sessionPath)).toHaveLength(1);
	});

	it("a fresh host reopening the file runs the session under its recorded persona", async () => {
		const scratch = await personaScratch();
		const predecessor = await personaHost(scratch);
		await predecessor.open({ sessionPath: scratch.sessionPath, cwd: scratch.cwd, persona: GUEST_PERSONA });
		await predecessor.dispose();

		const fresh = await personaHost(scratch);
		const reopened = await fresh.open({ sessionPath: scratch.sessionPath, retain_on_disconnect: true });
		expect(fresh.activeTools(reopened)).toEqual(["reply_to_message"]);
	});

	it("refuses an open naming another persona, with the live attach's persona_mismatch shape", async () => {
		const scratch = await personaScratch();
		const host = await personaHost(scratch);
		const first = await host.open({ sessionPath: scratch.sessionPath, cwd: scratch.cwd, persona: GUEST_PERSONA });
		await host.send({ type: "unload_session", sessionId: first });

		const refused = await host.send({
			type: "open_session",
			sessionPath: scratch.sessionPath,
			persona: { tools: ["reply_to_message", "send_message"] },
		});
		expect(refused.success).toBe(false);
		expect(refused.error).toBe("session_path_in_use");
		expect(refused.errorData).toMatchObject({ reason: "persona_mismatch", action: "open_a_new_session" });
	});

	it("refuses an open naming another folder than the one the persona was recorded for", async () => {
		const scratch = await personaScratch();
		const host = await personaHost(scratch);
		const first = await host.open({ sessionPath: scratch.sessionPath, cwd: scratch.cwd, persona: GUEST_PERSONA });
		await host.send({ type: "unload_session", sessionId: first });

		const refused = await host.send({
			type: "open_session",
			sessionPath: scratch.sessionPath,
			cwd: scratch.otherCwd,
			retain_on_disconnect: true,
		});
		expect(refused.success).toBe(false);
		expect(refused.errorData).toMatchObject({ reason: "persona_cwd_mismatch", recordedCwd: scratch.cwd });
		expect(host.registry.list()).toEqual([]);
	});

	it("refuses to open a file whose persona record it cannot restore, never running it unrestricted", async () => {
		const scratch = await personaScratch();
		const host = await personaHost(scratch);
		const first = await host.open({ sessionPath: scratch.sessionPath, cwd: scratch.cwd });
		await host.prompt(first, [fauxAssistantMessage("done")]);
		await host.send({ type: "unload_session", sessionId: first });
		await host.dispose();
		// A record the engine cannot parse (a tool list that is not a list) is the session's first record.
		const malformed = {
			type: "custom",
			customType: SESSION_PERSONA_ENTRY_TYPE,
			data: { persona: { tools: "reply_to_message" }, cwd: scratch.cwd },
			id: "7979bad0",
			parentId: null,
			timestamp: new Date(0).toISOString(),
		};
		await appendFile(scratch.sessionPath, `${JSON.stringify(malformed)}\n`, "utf8");

		const fresh = await personaHost(scratch);
		const refused = await fresh.send({ type: "open_session", sessionPath: scratch.sessionPath });
		expect(refused.success).toBe(false);
		expect(refused.errorData).toMatchObject({ reason: "persona_record_invalid" });
		expect(fresh.registry.list()).toEqual([]);
	});

	it("leaves a session opened without a persona unrestricted and its file without a record", async () => {
		const scratch = await personaScratch();
		const host = await personaHost(scratch);
		const first = await host.open({ sessionPath: scratch.sessionPath, cwd: scratch.cwd });
		const tools = host.activeTools(first);
		expect(tools).toEqual(expect.arrayContaining(["read", "edit", "write", "reply_to_message"]));
		await host.prompt(first, [fauxAssistantMessage("done")]);
		await host.send({ type: "unload_session", sessionId: first });

		const reopened = await host.open({ sessionPath: scratch.sessionPath, cwd: scratch.otherCwd });
		expect(host.activeTools(reopened)).toEqual(tools);
		expect(await personaRecords(scratch.sessionPath)).toEqual([]);
	});
});
