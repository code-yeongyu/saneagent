import { ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ClaudeCliLoginOptions,
	normalizePastedCode,
	startClaudeCliLogin,
} from "../src/core/extensions/builtin/anthropic-subscription/claude-cli-auth.ts";
import * as claudeCliProcess from "../src/core/extensions/builtin/anthropic-subscription/claude-cli-process.ts";

// The fixture replays the 2.1.306/2.1.334 `claude auth login --claudeai` stdout, `$BROWSER` call and exit codes.
const FIXTURE = join(import.meta.dirname, "fixtures", "claude-cli-auth", "fake-claude.mjs");
const roots: string[] = [];

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Recorded = { pid?: number; argv?: string[]; configDir?: string; stdin?: string };

function setup(mode: string, fixtureEnv: NodeJS.ProcessEnv = {}) {
	const root = mkdtempSync(join(tmpdir(), "senpi-claude-cli-login-"));
	roots.push(root);
	const executable = join(root, "claude");
	copyFileSync(FIXTURE, executable);
	chmodSync(executable, 0o755);
	const recordPath = join(root, "record.jsonl");
	const configDir = join(root, "account");
	const parentEnv: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		HOME: root,
		FAKE_CLAUDE_MODE: mode,
		FAKE_CLAUDE_RECORD: recordPath,
		...fixtureEnv,
	};
	const records = (): Recorded[] =>
		readFileSync(recordPath, "utf8")
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => JSON.parse(line) as Recorded);
	const options = (overrides: Partial<ClaudeCliLoginOptions> = {}): ClaudeCliLoginOptions => ({
		executable,
		configDir,
		method: "browser",
		parentEnv,
		signal: AbortSignal.timeout(10_000),
		...overrides,
	});
	return { options, records, configDir };
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

describe("claude auth login through the CLI (fixture 2.1.306/2.1.334 shapes)", () => {
	it.each(["login-auto", "login-auto-inline", "login-auto-terminal", "login-auto-bel"])(
		"captures both URLs and accepts successful browser login with %s output",
		async (mode) => {
			const { options } = setup(mode);
			const automatic: string[] = [];
			const manual: string[] = [];

			const login = startClaudeCliLogin(
				options({ onAutomaticUrl: (url) => automatic.push(url), onManualUrl: (url) => manual.push(url) }),
			);

			expect(await login.result).toEqual({ outcome: "success" });
			expect(automatic).toEqual([expect.stringContaining("redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback")]);
			// The visible URL, whole: "+" in the scope survives and no terminal sequence is left in it.
			expect(manual).toEqual([
				"https://claude.ai/oauth/authorize?code=true&client_id=fixture&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Aprofile+user%3Ainference&state=fixture-state",
			]);
		},
	);

	it.each([
		"https://claude.ai.evil.example/oauth/authorize?code=true&scope=user%3Aprofile+user%3Ainference",
		"https://claude.ai@evil.example/oauth/authorize?code=true",
		"https://evil.example/oauth/authorize?redirect=https%3A%2F%2Fclaude.ai",
		"http://claude.ai/oauth/authorize?code=true",
		"https://claude.ai:8443/oauth/authorize?code=true",
	])("never passes on a copy-code URL outside Claude's sign-in hosts: %s", async (url) => {
		const { options } = setup("login-auto-bel", { FAKE_CLAUDE_MANUAL_URL: url });
		const manual: string[] = [];

		const login = startClaudeCliLogin(options({ onManualUrl: (value) => manual.push(value) }));

		expect(await login.result).toEqual({ outcome: "success" });
		expect(manual).toEqual([]);
	});

	it.each([
		"login-paste",
		"login-paste-terminal",
		"login-paste-next-line",
		"login-paste-next-line-crlf",
		"login-paste-next-line-terminal",
	])("completes %s through the fallback URL and writes the pasted code only to stdin", async (mode) => {
		const { options, records, configDir } = setup(mode);
		const login = startClaudeCliLogin(
			options({
				onManualUrl: () => {
					expect(login.submitCode("https://platform.claude.com/oauth/code/callback?code=abc123&state=st456")).toBe(
						true,
					);
				},
			}),
		);

		expect(await login.result).toEqual({ outcome: "success" });
		const [start, pasted] = records();
		expect(start?.argv).toEqual(["auth", "login", "--claudeai"]);
		expect(start?.argv?.join(" ")).not.toContain("abc123");
		expect(start?.configDir).toBe(configDir);
		expect(pasted?.stdin).toBe("abc123#st456");
	});

	it("waits for the whole next-line URL across stdout chunks and reports it once", async () => {
		const { options } = setup("login-paste");
		const stdout = new PassThrough();
		const child = Object.assign(new ChildProcess(), { stdin: new PassThrough(), stdout, stderr: new PassThrough() });
		vi.spyOn(claudeCliProcess, "spawnClaudeCli").mockReturnValue(child);
		const manual: string[] = [];
		const url = "https://claude.com/cai/oauth/authorize?code=true&scope=user%3Aprofile+user%3Ainference";
		const login = startClaudeCliLogin(options({ method: "copy-code", onManualUrl: (value) => manual.push(value) }));
		try {
			// Drive separate data events: OS pipe writes may otherwise coalesce and hide a framing regression.
			for (const chunk of ["Opening browser to sign in…\nIf the browser didn't open, vis", "it:\r", "\n", url, "\r"])
				stdout.emit("data", chunk);
			expect(manual).toEqual([]);
			stdout.emit("data", "\nPaste code here if prompted > ");
			expect(manual).toEqual([url]);
			stdout.emit("data", "Login successful.\r\n");
			expect(manual).toEqual([url]);
		} finally {
			child.emit("close", 0, null);
			await login.result;
		}
	});

	it.each(["login-exit0-silent", "login-exit1-success", "login-auto-wrong-prefix"])(
		"rejects incomplete or failed login %s",
		async (mode) => {
			const { options } = setup(mode);
			const login = startClaudeCliLogin(options({ onManualUrl: () => login.submitCode("code#state") }));

			expect(await login.result).toEqual({ outcome: "failed", reason: "unexpected_exit" });
		},
	);

	it("maps an org refusal to a typed reason", async () => {
		const { options } = setup("login-org-denied");

		expect(await startClaudeCliLogin(options()).result).toEqual({ outcome: "failed", reason: "org_not_allowed" });
	});

	it("copy-code login discards the one-click URL", async () => {
		const { options } = setup("login-auto");
		const automatic: string[] = [];

		const login = startClaudeCliLogin(options({ method: "copy-code", onAutomaticUrl: (url) => automatic.push(url) }));

		expect(await login.result).toEqual({ outcome: "success" });
		expect(automatic).toEqual([]);
	});

	// The fixture ignores SIGTERM, so only the SIGKILL after the grace period can end it. Timers are faked and
	// advanced once the CLI has printed its URL, so the kill never races the child's startup.
	it("cancel kills the child, escalating to SIGKILL when SIGTERM is ignored", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { options, records } = setup("login-hang");
		const controller = new AbortController();

		const login = startClaudeCliLogin(
			options({
				signal: controller.signal,
				onManualUrl: () => {
					controller.abort();
					vi.advanceTimersByTime(5_000);
				},
			}),
		);

		expect(await login.result).toEqual({ outcome: "cancelled" });
		const pid = records()[0]?.pid ?? 0;
		expect(pid).toBeGreaterThan(0);
		expect(isAlive(pid)).toBe(false);
	});

	it("the idle timeout kills the child", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { options, records } = setup("login-hang");

		const login = startClaudeCliLogin(options({ onManualUrl: () => vi.advanceTimersByTime(10 * 60 * 1000 + 5_000) }));

		expect(await login.result).toEqual({ outcome: "timeout" });
		expect(isAlive(records()[0]?.pid ?? 0)).toBe(false);
	});
});

describe("normalizePastedCode", () => {
	it.each([
		["abc#def", "abc#def"],
		["  abc  ", "abc"],
		["https://platform.claude.com/oauth/code/callback?code=abc&state=def", "abc#def"],
		["code=abc&state=def", "abc#def"],
		["", undefined],
		["abc\ndef", undefined],
	])("%j -> %j", (input, expected) => {
		expect(normalizePastedCode(input)).toBe(expected);
	});
});
