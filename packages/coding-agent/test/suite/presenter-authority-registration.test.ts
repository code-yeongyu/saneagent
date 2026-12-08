import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	cleanup,
	discover,
	publicModule,
	readOutcome,
	registeringExtension,
	runCli,
	scratch,
	slotModule,
	startHost,
} from "./presenter-authority-registration-support.ts";

// Security contract (D11, senpi#4249): a PresenterAccountAuthority reaches the RPC host only from code the embedding
// distribution runs before main(); main() seals the process-global slot first, so no extension or later code can fill it.

afterEach(cleanup, 60_000);

const HOST_TIMEOUT_MS = 120_000;
const enforcedHost = (socket: string) => [
	"--mode",
	"rpc",
	"--multi-session",
	"--listen",
	`unix://${socket}`,
	"--mcp-presenter-enforcement",
	"--no-skills",
	"--no-context-files",
];

/** A complete authority in script source, naming its account. */
const AUTHORITY = `const authority = (account) => ({ hostAccount: () => account, verify: async () => ({ ok: false, reason: "attestation_signature" }), onAccountChange: () => () => {} });`;

/** Runs one script against the slot module in a fresh process, so every case sees a fresh global. */
async function slotScript(body: string): Promise<unknown> {
	const at = await scratch();
	const file = join(at.root, "slot-case.mjs");
	await writeFile(file, body);
	const run = spawnSync(process.execPath, [file], { encoding: "utf8" });
	if (run.status !== 0) throw new Error(`slot script failed (${run.status}):\n${run.stdout}${run.stderr}`);
	return JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "null");
}

describe("presenter account authority slot", () => {
	it("is first-wins before the seal and refuses every registration after it", async () => {
		const result = await slotScript(`
import { registerPresenterAccountAuthority, takePresenterAccountAuthority } from ${JSON.stringify(slotModule)};
${AUTHORITY}
const outcome = (fn) => { try { fn(); return "ok"; } catch (error) { return error.message; } };
registerPresenterAccountAuthority(authority("first"));
const second = outcome(() => registerPresenterAccountAuthority(authority("second")));
const taken = takePresenterAccountAuthority();
const late = outcome(() => registerPresenterAccountAuthority(authority("late")));
const again = takePresenterAccountAuthority();
console.log(JSON.stringify({ second, first: taken?.hostAccount(), late, sameOnReread: again === taken }));
`);
		expect(result).toEqual({
			second: "presenter_authority_already_registered",
			first: "first",
			late: "presenter_authority_sealed",
			sameOnReread: true,
		});
	});

	// senpi#5901: refused at the public boundary with a typed error, and the slot stays open for a real registration.
	it("refuses a value that is not an authority and leaves the slot unregistered", async () => {
		const result = await slotScript(`
import { registerPresenterAccountAuthority, takePresenterAccountAuthority } from ${JSON.stringify(slotModule)};
${AUTHORITY}
const outcome = (fn) => { try { fn(); return "ok"; } catch (error) { return \`\${error.name}:\${error.code}\`; } };
const refused = [null, undefined, {}, { hostAccount: () => "partial" }, "authority"].map((value) => outcome(() => registerPresenterAccountAuthority(value)));
const real = outcome(() => registerPresenterAccountAuthority(authority("real")));
console.log(JSON.stringify({ refused, real, taken: takePresenterAccountAuthority()?.hostAccount() }));
`);
		expect(result).toEqual({
			refused: Array(5).fill("PresenterAuthorityRegistrationError:presenter_authority_invalid"),
			real: "ok",
			taken: "real",
		});
	});

	// senpi#5901: the package entry registers only; the authority is read back through the internal slot module alone.
	it("exposes only registration through the public package entry", async () => {
		const result = await slotScript(`
const entry = await import(${JSON.stringify(publicModule)});
console.log(JSON.stringify(Object.keys(entry).sort()));
`);
		expect(result).toEqual(["registerPresenterAccountAuthority"]);
	});

	// senpi#5901: every way a value can sit under the key before this module runs reads as empty and sealed for good.
	it.each([
		["a configurable data property", `globalThis[key] = "planted";`],
		[
			"a non-configurable writable data property",
			`Object.defineProperty(globalThis, key, { value: "planted", writable: true, configurable: false });`,
		],
		[
			"an accessor",
			`Object.defineProperty(globalThis, key, { get: () => ({ register() {}, take: () => ({ hostAccount: () => "accessor" }) }), configurable: true });`,
		],
		[
			"a value on the prototype chain",
			`Object.prototype[key] = { register() {}, take: () => ({ hostAccount: () => "inherited" }) };`,
		],
	])("stays empty and sealed for good when %s was planted under its key", async (_shape, plant) => {
		const result = await slotScript(`
const key = Symbol.for("senpi.presenterAccountAuthority.v1");
${plant}
const { registerPresenterAccountAuthority, takePresenterAccountAuthority } = await import(${JSON.stringify(slotModule)});
${AUTHORITY}
const outcome = (fn) => { try { fn(); return "ok"; } catch (error) { return error.message; } };
const first = takePresenterAccountAuthority();
const register = outcome(() => registerPresenterAccountAuthority(authority("late")));
outcome(() => { globalThis[key] = { register() {}, take: () => ({ hostAccount: () => "swapped" }) }; });
const afterSwap = takePresenterAccountAuthority()?.hostAccount?.();
console.log(JSON.stringify({ first: first ?? null, register, afterSwap: afterSwap ?? null }));
`);
		expect(result).toEqual({ first: null, register: "presenter_authority_sealed", afterSwap: null });
	});

	it("is shared by a second instance of the slot module, as the runtime-snapshot hand-off loads one", async () => {
		const result = await slotScript(`
const a = await import(${JSON.stringify(slotModule)});
const b = await import(${JSON.stringify(`${slotModule}?second-instance`)});
${AUTHORITY}
a.registerPresenterAccountAuthority(authority("from-a"));
console.log(JSON.stringify({ distinct: a !== b, seen: b.takePresenterAccountAuthority()?.hostAccount() }));
`);
		expect(result).toEqual({ distinct: true, seen: "from-a" });
	});
});

describe.skipIf(process.platform === "win32")("presenter account authority through the CLI", () => {
	it(
		"an enforced host with no registration answers discover without a control endpoint",
		async () => {
			const at = await scratch();
			await startHost(at, false, [...enforcedHost(at.socket), "--no-extensions"], "senpi rpc listening on");
			const reply = await discover(at.socket, at.cwd);
			expect(reply).toMatchObject({ ok: true });
			expect(reply.context).not.toHaveProperty("controlEndpoint");
		},
		HOST_TIMEOUT_MS,
	);

	it(
		"an enforced host whose embedding entry registered an authority answers discover with its control endpoint",
		async () => {
			const at = await scratch();
			await startHost(at, true, [...enforcedHost(at.socket), "--no-extensions"], "senpi rpc listening on");
			const reply = await discover(at.socket, at.cwd);
			expect(reply).toMatchObject({ ok: true });
			expect(typeof (reply.context as { controlEndpoint?: unknown }).controlEndpoint).toBe("string");
		},
		HOST_TIMEOUT_MS,
	);

	it(
		"an extension cannot register at open_session on an in-process host",
		async () => {
			const at = await scratch();
			const outcome = join(at.root, "open-session-outcome.txt");
			const extension = join(at.root, "registering-extension.mjs");
			await writeFile(extension, registeringExtension(outcome));
			await startHost(at, false, [...enforcedHost(at.socket), "--extension", extension], "senpi rpc listening on");
			const reply = await discover(at.socket, at.cwd);
			expect(await readOutcome(outcome)).toBe("presenter_authority_sealed");
			expect(reply.context).not.toHaveProperty("controlEndpoint");
		},
		HOST_TIMEOUT_MS,
	);

	it(
		"a host child started by a supervisor does not inherit the supervisor's registration",
		async () => {
			const at = await scratch();
			await startHost(
				at,
				true,
				[
					"--internal-rpc-host-supervisor",
					"--socket",
					at.socket,
					"--agent-dir",
					at.agentDir,
					"--mcp-presenter-enforcement",
				],
				"senpi rpc host ready",
			);
			const reply = await discover(at.socket, at.cwd);
			expect(reply).toMatchObject({ ok: true });
			expect(reply.context).not.toHaveProperty("controlEndpoint");
		},
		HOST_TIMEOUT_MS,
	);

	// senpi#5901: the design named the print path; list-models is kept beside it. Both load extensions inside main().
	it.each([
		["list-models", ["--list-models"]],
		["print", ["-p", "hello"]],
	])(
		"an extension cannot register while main() loads it on the %s path",
		async (_path, args) => {
			const at = await scratch();
			const outcome = join(at.root, "main-path-outcome.txt");
			const extension = join(at.root, "registering-extension.mjs");
			await writeFile(extension, registeringExtension(outcome));
			const run = await runCli(at, false, [...args, "--extension", extension]);
			expect(await readOutcome(outcome).catch(() => `no outcome (exit ${run.code}):\n${run.output}`)).toBe(
				"presenter_authority_sealed",
			);
		},
		HOST_TIMEOUT_MS,
	);
});
