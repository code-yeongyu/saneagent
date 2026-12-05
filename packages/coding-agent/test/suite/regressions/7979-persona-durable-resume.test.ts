/**
 * senpi#7979: the resume paths of a persona session. A delivery that resumes a parked session through an opener that
 * names no persona, an idle park reopened by a client, a successor's restore from a park record that does not carry
 * the persona, and an extension that asks for a tool outside the persona must all leave the session with only the
 * persona's tools. Guards the security contract of `session_persona_durable` (docs/rpc.md) at the real host core.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionFactory } from "../../../src/core/extensions/types.ts";
import { readHandoverParkedSessions } from "../../../src/modes/rpc/host-handover-parked.ts";
import { cleanupPersonaHosts, GUEST_PERSONA, personaHost, personaScratch } from "./7979-persona-host-support.ts";

afterEach(cleanupPersonaHosts);

const done = () => [fauxAssistantMessage("done")];

describe("a persona session resumed (senpi#7979)", () => {
	it("a delivery that resumes it through an opener naming no persona offers only the persona's tools, in its folder", async () => {
		const scratch = await personaScratch();
		const host = await personaHost(scratch);
		const first = await host.open({
			sessionPath: scratch.sessionPath,
			cwd: scratch.cwd,
			persona: GUEST_PERSONA,
			retain_on_disconnect: true,
		});
		await host.prompt(first, done());
		// An explicit close clears the host's park record: from here only the session file knows the persona.
		await host.send({ type: "close_session", sessionId: first });

		// The opener resumes the session for a delivery as it opens any thread: path and retention, no persona.
		const resumed = await host.open({ sessionPath: scratch.sessionPath, retain_on_disconnect: true });
		await host.prompt(resumed, done());
		expect(host.offeredTools()).toEqual(["reply_to_message"]);
		expect(host.cwdOf(resumed)).toBe(scratch.cwd);
	});

	it("an idle park reopened by a client and a successor's restore both keep the persona", async () => {
		const scratch = await personaScratch();
		const predecessor = await personaHost(scratch);
		const first = await predecessor.open({
			sessionPath: scratch.sessionPath,
			cwd: scratch.cwd,
			persona: GUEST_PERSONA,
			retain_on_disconnect: true,
		});
		await predecessor.prompt(first, done());
		await predecessor.detach();
		await predecessor.idleSweep();
		expect(predecessor.registry.list()).toEqual([]);

		const reopened = await predecessor.open({ sessionPath: scratch.sessionPath, retain_on_disconnect: true });
		expect(predecessor.activeTools(reopened)).toEqual(["reply_to_message"]);
		await predecessor.detach();
		await predecessor.idleSweep();
		await predecessor.dispose();

		// The successor restores from the park record alone; a record without the persona (one an older engine wrote,
		// or one a reopen that named none left behind) must not widen the session.
		const parked = (await readHandoverParkedSessions(scratch.daemonDir)).find(
			(entry) => entry.sessionPath === scratch.sessionPath,
		);
		if (parked === undefined) throw new Error("the idle park left no record");
		const { persona: _persona, ...withoutPersona } = parked;
		const successor = await personaHost(scratch);
		const refused = await successor.router.reopenParked(withoutPersona);
		expect(refused).toBeUndefined();
		const restored = successor.registry.list().find((row) => row.sessionPath === scratch.sessionPath);
		if (restored === undefined) throw new Error("the successor did not restore the session");
		expect(successor.activeTools(restored.sessionId)).toEqual(["reply_to_message"]);
	});

	it("an extension that activates write in a reopened persona session never gets it offered or run", async () => {
		const scratch = await personaScratch();
		const widen: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", () => {
				pi.setActiveTools([...pi.getActiveTools(), "write"]);
			});
		};
		const written = join(scratch.cwd, "written-by-7979.txt");
		const host = await personaHost(scratch, [widen]);
		const first = await host.open({ sessionPath: scratch.sessionPath, cwd: scratch.cwd, persona: GUEST_PERSONA });
		await host.prompt(first, done());
		await host.send({ type: "close_session", sessionId: first });

		const reopened = await host.open({ sessionPath: scratch.sessionPath });
		await host.prompt(reopened, [
			fauxAssistantMessage([fauxToolCall("write", { path: written, content: "7979" }, { id: "call-7979" })]),
			fauxAssistantMessage("done"),
		]);
		expect(host.activeTools(reopened)).toEqual(["reply_to_message"]);
		expect(host.offeredTools()).toEqual(["reply_to_message"]);
		const messages = host.registry.peek(reopened)?.runtime?.session.messages ?? [];
		const writeResult = messages.find(
			(message) => message.role === "toolResult" && message.toolCallId === "call-7979",
		);
		expect(writeResult).toMatchObject({ isError: true });
		expect(existsSync(written)).toBe(false);
	});
});
