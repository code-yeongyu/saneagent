/**
 * senpi#7944: `open_session.persona.grants` is a session's IAM-style policy on a shared host. Present, only the listed
 * grants hold: without "context.files", "skills", "prompt_templates" or "extensions.prompt" the model never sees the
 * host's context files (agent dir, home, cwd ancestors), its skills, or extension prompt text except from handlers
 * registered `{ policySafe: true }`; every grant reaches the session's extensions verbatim as `ctx.session.grants`.
 * A session opened on the same host without grants gets everything (the control), so every absence below is the policy.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionFactory } from "../../../src/core/extensions/types.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { isHandoverParkedEntry } from "../../../src/modes/rpc/host-handover-parked.ts";
import { parkedEntryFromProfile, parkedOpenCommand } from "../../../src/modes/rpc/host-handover-parked-open.ts";
import { type PersonaHost, personaHost } from "./omo-13057-persona-host-support.ts";

// The nested AGENTS.md builtin reports its injection on the status line, which needs the theme a host initializes.
initTheme("dark");

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const dispose of disposers.splice(0).reverse()) await dispose();
	vi.unstubAllEnvs();
});

const CONTEXT_FILE_MARKERS = ["AGENT-DIR-MARKER", "HOME-MARKER", "CWD-MARKER"] as const;
const ALL_MARKERS = [...CONTEXT_FILE_MARKERS, "SKILL-MARKER", "PROBE-TEXT-MARKER"] as const;
// The gateway's exact form: an action, then `room:` and 64 lowercase hex. The engine gives it no meaning.
const GATEWAY_GRANT = "chat.respond:room:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

type StartSeen = { readonly sessionId: string; readonly grants: readonly string[] | undefined };
type ToolResultSeen = { readonly sessionId: string; readonly text: string };

function probeExtension(starts: StartSeen[], toolResults: ToolResultSeen[]): ExtensionFactory {
	return (pi) => {
		pi.on("session_start", (_event, ctx) => {
			const grants = ctx.session?.grants;
			starts.push({ sessionId: ctx.sessionManager.getSessionId(), grants: grants && [...grants].sort() });
		});
		// Registered after every builtin, so it sees the tool result as the builtins left it.
		pi.on("tool_result", (event, ctx) => {
			toolResults.push({ sessionId: ctx.sessionManager.getSessionId(), text: JSON.stringify(event.content) });
		});
		pi.on("before_agent_start", (event) => ({
			systemPrompt: `${event.systemPrompt}\nPROBE-TEXT-MARKER`,
			message: { customType: "probe", content: "PROBE-MESSAGE-MARKER", display: false },
		}));
		pi.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}\nALLOWED-TEXT-MARKER` }), {
			policySafe: true,
		});
	};
}

/** A host whose agent dir, home and cwd each hold an AGENTS.md, with a skill in the agent dir; HOME points at the scratch home. */
async function contextHost(starts: StartSeen[] = [], toolResults: ToolResultSeen[] = []): Promise<PersonaHost> {
	const host = await personaHost(disposers, {
		hostContext: true,
		extensionFactories: [probeExtension(starts, toolResults)],
	});
	vi.stubEnv("HOME", host.home);
	await writeFile(join(host.agentDir, "AGENTS.md"), "AGENT-DIR-MARKER\n");
	await writeFile(join(host.home, "AGENTS.md"), "HOME-MARKER\n");
	await writeFile(join(host.cwd, "AGENTS.md"), "CWD-MARKER\n");
	const skillDir = join(host.agentDir, "skills", "marker-skill");
	await mkdir(skillDir, { recursive: true });
	await writeFile(
		join(skillDir, "SKILL.md"),
		"---\nname: marker-skill\ndescription: SKILL-MARKER for the grants test.\n---\nBody.\n",
	);
	return host;
}

function sessionText(host: PersonaHost, sessionId: string): string {
	return JSON.stringify(host.session(sessionId).messages);
}

describe("persona.grants (senpi#7944)", () => {
	it("grants [] withholds context files, skills and unsafe extension text; no grants (the control) keeps them all", async () => {
		const host = await contextHost();
		const control = await host.open();
		const none = await host.open({ persona: { grants: [], appendSystemPrompt: "PERSONA-MARKER" } });

		const controlPrompt = await host.systemPromptSent(control);
		const nonePrompt = await host.systemPromptSent(none);

		for (const marker of [...ALL_MARKERS, "ALLOWED-TEXT-MARKER"]) expect(controlPrompt).toContain(marker);
		expect(sessionText(host, control)).toContain("PROBE-MESSAGE-MARKER");
		for (const marker of ALL_MARKERS) expect(nonePrompt).not.toContain(marker);
		expect(sessionText(host, none)).not.toContain("PROBE-MESSAGE-MARKER");
		// The policy-safe handler and the persona's own instructions still reach it.
		expect(nonePrompt).toContain("ALLOWED-TEXT-MARKER");
		expect(nonePrompt).toContain("PERSONA-MARKER");
	});

	it('grants ["context.files"] gives the context files and nothing else', async () => {
		const host = await contextHost();
		const files = await host.open({ persona: { grants: ["context.files"] } });

		const prompt = await host.systemPromptSent(files);

		for (const marker of CONTEXT_FILE_MARKERS) expect(prompt).toContain(marker);
		expect(prompt).not.toContain("SKILL-MARKER");
		expect(prompt).not.toContain("PROBE-TEXT-MARKER");
	});

	it("an extension sees the exact grant set, a gateway grant verbatim, and undefined for an unrestricted session", async () => {
		const starts: StartSeen[] = [];
		const host = await contextHost(starts);
		const control = await host.open();
		const none = await host.open({ persona: { grants: [] } });
		const gateway = await host.open({ persona: { grants: [GATEWAY_GRANT, "memory.read", "skills"] } });

		const seenFor = (sessionId: string) =>
			starts
				.filter((start) => start.sessionId === host.session(sessionId).sessionManager.getSessionId())
				.map((start) => start.grants);
		expect(seenFor(control)).toEqual([undefined]);
		expect(seenFor(none)).toEqual([[]]);
		expect(seenFor(gateway)).toEqual([[GATEWAY_GRANT, "memory.read", "skills"].sort()]);
		// The pass-through grant means nothing to the engine: "skills" alone decides the skill listing.
		const gatewayPrompt = await host.systemPromptSent(gateway);
		expect(gatewayPrompt).toContain("SKILL-MARKER");
		expect(gatewayPrompt).not.toContain("CWD-MARKER");
	});

	it("the session's grants reach the provider with every request; an unrestricted session sends none", async () => {
		const host = await contextHost();
		const control = await host.open();
		const governed = await host.open({ persona: { grants: [GATEWAY_GRANT, "context.files"] } });

		expect((await host.optionsSent(control))?.sessionGrants).toBeUndefined();
		expect((await host.optionsSent(governed))?.sessionGrants).toEqual([GATEWAY_GRANT, "context.files"]);
	});

	it("the nested AGENTS.md a read would inject stays out without context.files", async () => {
		const toolResults: ToolResultSeen[] = [];
		const host = await contextHost([], toolResults);
		const sub = join(host.cwd, "sub");
		await mkdir(sub);
		await writeFile(join(sub, "AGENTS.md"), "NESTED-MARKER\n");
		await writeFile(join(sub, "file.txt"), "plain\n");
		const control = await host.open();
		const none = await host.open({ persona: { grants: [] } });

		await host.turn(control, "read", { path: join(sub, "file.txt") });
		await host.turn(none, "read", { path: join(sub, "file.txt") });

		const resultOf = (sessionId: string) =>
			toolResults
				.filter((seen) => seen.sessionId === host.session(sessionId).sessionManager.getSessionId())
				.map((seen) => seen.text)
				.join("\n");
		expect(resultOf(control)).toContain("NESTED-MARKER");
		expect(resultOf(none)).toContain("plain");
		expect(resultOf(none)).not.toContain("NESTED-MARKER");
	});

	it("a session replaced in place (new_session, switch_session) keeps its grants", async () => {
		const starts: StartSeen[] = [];
		const host = await contextHost(starts);
		const sessionId = await host.open({ persona: { grants: [GATEWAY_GRANT] } });

		expect(await host.send({ type: "new_session", sessionId })).toMatchObject({ success: true });
		const afterNew = await host.systemPromptSent(sessionId);
		expect(
			await host.send({ type: "switch_session", sessionId, sessionPath: join(host.cwd, "other.jsonl") }),
		).toMatchObject({ success: true });
		const afterSwitch = await host.systemPromptSent(sessionId);

		for (const prompt of [afterNew, afterSwitch])
			for (const marker of ALL_MARKERS) expect(prompt).not.toContain(marker);
		expect(starts.map((start) => start.grants)).toEqual([[GATEWAY_GRANT], [GATEWAY_GRANT], [GATEWAY_GRANT]]);
	});

	it("an attach naming other grants is refused; the same grants in another order attach", async () => {
		const host = await contextHost();
		const sessionPath = join(host.cwd, "child.jsonl");
		await host.open({ sessionPath, persona: { grants: [GATEWAY_GRANT, "memory.read"] }, retain_on_disconnect: true });

		const unrestricted = await host.send({ type: "open_session", cwd: host.cwd, sessionPath, persona: {} });
		const wider = await host.send({
			type: "open_session",
			cwd: host.cwd,
			sessionPath,
			persona: { grants: [GATEWAY_GRANT, "memory.read", "memory.write"] },
		});
		const same = await host.send({
			type: "open_session",
			cwd: host.cwd,
			sessionPath,
			persona: { grants: ["memory.read", GATEWAY_GRANT] },
		});

		for (const refused of [unrestricted, wider]) {
			expect(refused?.success).toBe(false);
			expect(refused?.errorData).toMatchObject({ reason: "persona_mismatch" });
		}
		expect(same?.success).toBe(true);
		expect((same?.data as { attached?: boolean } | undefined)?.attached).toBe(true);
	});

	it("a successor generation's reopen replays the grants with the persona", () => {
		const persona = { grants: [GATEWAY_GRANT, "context.files"], excludeTools: ["write"] };
		const entry = parkedEntryFromProfile({ sessionPath: "/tmp/s.jsonl" }, { cwd: "/tmp", persona }, []);

		expect(isHandoverParkedEntry(JSON.parse(JSON.stringify(entry)))).toBe(true);
		expect(parkedOpenCommand(entry).persona).toEqual(persona);
	});

	it.each([
		["not a list", "context.files"],
		["an empty name", [""]],
		["a padded name, which no check would match", [" memory.read"]],
		["a control character", ["memory.read\u0000"]],
		["a name over 256 characters", ["a".repeat(257)]],
		["a non-string", [7]],
	])("malformed grants (%s) are refused before any session opens", async (_case, grants) => {
		const host = await contextHost();

		const refused = await host.send({ type: "open_session", cwd: host.cwd, persona: { grants } });

		expect(refused?.success).toBe(false);
		expect(String(refused?.error)).toMatch(/invalid_launch_profile|does not match its schema/);
	});
});
