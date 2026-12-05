/**
 * oh-my-openagent#13057: `open_session.persona` gives a host session its opener's instructions and tool policy, as
 * `--append-system-prompt` / `--tools` / `--exclude-tools` give them to a process, and never more than the host's own.
 *
 * Runs the real multi-session host core (registry, router, writer) over the real `createCliRuntimeFactory`, so each
 * session's tools are resolved exactly as in a daemon-opened session. Only the model is faked: it records the tools
 * each request offered and calls the tool the case names, which writes a marker file when it runs.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isHandoverParkedEntry } from "../../../src/modes/rpc/host-handover-parked.ts";
import { parkedEntryFromProfile, parkedOpenCommand } from "../../../src/modes/rpc/host-handover-parked-open.ts";
import { personaHost as openPersonaHost } from "./omo-13057-persona-host-support.ts";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const dispose of disposers.splice(0).reverse()) await dispose();
});

const personaHost = (hostFlags: readonly string[] = []) => openPersonaHost(disposers, { hostFlags });

const marker = (cwd: string, name: string) => ({ path: join(cwd, name), content: "ran" });

describe("open_session.persona (oh-my-openagent#13057)", () => {
	it("a denied tool is absent from the session's tool list and a call to it never runs; the same session without a persona has it (control)", async () => {
		const host = await personaHost();
		const denied = await host.open({ persona: { excludeTools: ["write"] } });
		const control = await host.open();

		const offeredDenied = await host.turn(denied, "write", marker(host.cwd, "denied.txt"));
		const offeredControl = await host.turn(control, "write", marker(host.cwd, "control.txt"));

		expect(offeredDenied).not.toContain("write");
		expect(offeredDenied).toContain("read");
		await expect(readFile(join(host.cwd, "denied.txt"), "utf8")).rejects.toThrow();
		expect(offeredControl).toContain("write");
		expect(await readFile(join(host.cwd, "control.txt"), "utf8")).toBe("ran");
	});

	it("an allow list leaves only those tools; an absent one leaves the host's", async () => {
		const host = await personaHost();
		const allowed = await host.open({ persona: { tools: ["read", "grep"] } });
		const absent = await host.open({ persona: { appendSystemPrompt: "SYNTHETIC-PERSONA" } });

		expect([...host.session(allowed).getActiveToolNames()].sort()).toEqual(["grep", "read"]);
		expect(host.session(absent).getActiveToolNames()).toEqual(host.session(await host.open()).getActiveToolNames());
	});

	it("an empty allow list leaves no tools at all", async () => {
		const host = await personaHost();
		const none = await host.open({ persona: { tools: [] } });

		expect(host.session(none).getActiveToolNames()).toEqual([]);
	});

	it("a persona never widens the host: an allow list naming a tool the host excludes does not enable it", async () => {
		const host = await personaHost(["--exclude-tools", "write"]);
		const asking = await host.open({ persona: { tools: ["read", "write"] } });

		const offered = await host.turn(asking, "write", marker(host.cwd, "widened.txt"));

		expect([...offered].sort()).toEqual(["read"]);
		await expect(readFile(join(host.cwd, "widened.txt"), "utf8")).rejects.toThrow();
	});

	it("the instructions reach the system prompt as literal text, even when they name an existing file", async () => {
		const host = await personaHost();
		const path = join(host.cwd, "persona.md");
		await writeFile(path, "FILE-CONTENT-MUST-NOT-APPEAR");
		const literal = await host.open({ persona: { appendSystemPrompt: "SYNTHETIC-PERSONA: answer only in haiku." } });
		const pathLike = await host.open({ persona: { appendSystemPrompt: path } });

		expect(host.session(literal).systemPrompt).toContain("SYNTHETIC-PERSONA: answer only in haiku.");
		expect(host.session(pathLike).systemPrompt).toContain(path);
		expect(host.session(pathLike).systemPrompt).not.toContain("FILE-CONTENT-MUST-NOT-APPEAR");
	});

	it("an attach naming another persona is refused; the same persona attaches", async () => {
		const host = await personaHost();
		const sessionPath = join(host.cwd, "child.jsonl");
		const persona = { excludeTools: ["write"] };
		await host.open({ sessionPath, persona, retain_on_disconnect: true });

		const wider = await host.send({
			type: "open_session",
			cwd: host.cwd,
			sessionPath,
			persona: { excludeTools: [] },
		});
		const unrestricted = await host.send({ type: "open_session", cwd: host.cwd, sessionPath, persona: {} });
		const same = await host.send({ type: "open_session", cwd: host.cwd, sessionPath, persona });

		for (const refused of [wider, unrestricted]) {
			expect(refused?.success).toBe(false);
			expect(refused?.errorData).toMatchObject({ reason: "persona_mismatch" });
		}
		expect(same?.success).toBe(true);
		expect((same?.data as { attached?: boolean } | undefined)?.attached).toBe(true);
	});

	it("a session replaced in place (new_session, switch_session) keeps its persona", async () => {
		const host = await personaHost();
		const other = join(host.cwd, "other.jsonl");
		const persona = { appendSystemPrompt: "SYNTHETIC-PERSONA", excludeTools: ["write"] };
		const sessionId = await host.open({ persona });

		expect(await host.send({ type: "new_session", sessionId })).toMatchObject({ success: true });
		const afterNew = host.session(sessionId);
		expect(afterNew.getActiveToolNames()).not.toContain("write");
		expect(afterNew.systemPrompt).toContain("SYNTHETIC-PERSONA");

		expect(await host.send({ type: "switch_session", sessionId, sessionPath: other })).toMatchObject({
			success: true,
		});
		const afterSwitch = host.session(sessionId);
		expect(afterSwitch.getActiveToolNames()).not.toContain("write");
		expect(afterSwitch.systemPrompt).toContain("SYNTHETIC-PERSONA");
	});

	it("a persona allowlist on a host that restricts its built-in tools by default is refused, never widened", async () => {
		const host = await personaHost(["--no-builtin-tools"]);

		const refused = await host.send({ type: "open_session", cwd: host.cwd, persona: { tools: ["read", "write"] } });
		const denyOnly = await host.send({ type: "open_session", cwd: host.cwd, persona: { excludeTools: ["write"] } });

		expect(refused?.success).toBe(false);
		expect(String(refused?.error)).toContain("persona_tools_unsupported");
		expect(denyOnly?.success).toBe(true);
	});

	it("a claim that names a persona never takes a session parked without it; the same claim without one does (control)", async () => {
		const host = await personaHost();
		expect(await host.send({ type: "park_session", cwd: host.cwd })).toMatchObject({ success: true });

		const withPersona = await host.send({
			type: "claim_session",
			cwd: host.cwd,
			persona: { excludeTools: ["write"] },
		});
		const without = await host.send({ type: "claim_session", cwd: host.cwd });

		expect(withPersona?.data).toMatchObject({ claimed: false });
		expect(without?.data).toHaveProperty("sessionId");
	});

	it.each([
		["a non-object", "deny"],
		["an unknown key", { excludeTools: ["write"], allowEverything: true }],
		["a non-string tool", { tools: [7] }],
		["a padded tool name, which would deny nothing", { excludeTools: [" write"] }],
		["instructions over the byte budget", { appendSystemPrompt: "\u{AC00}".repeat(40_000) }],
	])("a malformed persona (%s) is refused before any session opens", async (_case, persona) => {
		const host = await personaHost();

		const refused = await host.send({ type: "open_session", cwd: host.cwd, persona });

		expect(refused?.success).toBe(false);
		expect(String(refused?.error)).toMatch(/invalid_launch_profile|does not match its schema/);
	});
});

describe("a successor generation reopens a parked session with its persona (oh-my-openagent#13057)", () => {
	const persona = { appendSystemPrompt: "SYNTHETIC-PERSONA", tools: ["read"], excludeTools: ["write"] };

	it("the park records the persona and the reopen replays it", () => {
		const entry = parkedEntryFromProfile({ sessionPath: "/tmp/s.jsonl" }, { cwd: "/tmp", persona }, []);

		expect(isHandoverParkedEntry(JSON.parse(JSON.stringify(entry)))).toBe(true);
		expect(parkedOpenCommand(entry).persona).toEqual(persona);
	});

	it("a park whose persona is malformed is not a reopenable entry, so the session is never reopened without it", () => {
		const entry = { sessionPath: "/tmp/s.jsonl", retainOnDisconnect: true, persona: { tools: "read" } };

		expect(isHandoverParkedEntry(entry)).toBe(false);
	});
});
