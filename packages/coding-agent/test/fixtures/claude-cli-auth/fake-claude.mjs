#!/usr/bin/env node
// A stand-in for the bundled Claude Code CLI (2.1.306) `auth` commands: it replays the stdout lines,
// exit codes and `$BROWSER` call that `claude auth login|status|logout` make, and records what it was
// given (argv, the names of its environment, the configured dir, stdin) to FAKE_CLAUDE_RECORD.
// FAKE_CLAUDE_MODE picks the scenario. No network, no credential store.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const mode = process.env.FAKE_CLAUDE_MODE ?? "login-paste";
const record = (entry) => {
	if (process.env.FAKE_CLAUDE_RECORD) appendFileSync(process.env.FAKE_CLAUDE_RECORD, `${JSON.stringify(entry)}\n`);
};
record({
	pid: process.pid,
	argv: process.argv.slice(2),
	envNames: Object.keys(process.env).sort(),
	configDir: process.env.CLAUDE_CONFIG_DIR,
	noColor: process.env.NO_COLOR,
	cwd: process.cwd(),
});

const [group, command] = process.argv.slice(2);
// The real copy-code URL joins its scopes with "+"; FAKE_CLAUDE_MANUAL_URL replaces it to print a foreign URL.
const MANUAL_URL =
	process.env.FAKE_CLAUDE_MANUAL_URL ??
	"https://claude.ai/oauth/authorize?code=true&client_id=fixture&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Aprofile+user%3Ainference&state=fixture-state";
const AUTOMATIC_URL =
	"https://claude.ai/oauth/authorize?code=true&client_id=fixture&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&state=fixture-state";

if (group === "auth" && command === "status") {
	const statuses = {
		"status-claudeai": {
			loggedIn: true,
			authMethod: "claude.ai",
			apiProvider: "firstParty",
			email: "user@example.com",
			orgId: "org-fixture",
			orgName: "Fixture Org",
			subscriptionType: "max",
			configDirectory: process.env.CLAUDE_CONFIG_DIR,
		},
		"status-apikey": { loggedIn: true, authMethod: "api_key", apiProvider: "firstParty", apiKeySource: "ANTHROPIC_API_KEY" },
		"status-bedrock": { loggedIn: true, authMethod: "claude.ai", apiProvider: "bedrock" },
		"status-loggedout": { loggedIn: false, authMethod: "none", apiProvider: "firstParty" },
	};
	if (mode === "status-garbage") {
		process.stdout.write("not json\n");
		process.exit(0);
	}
	// FAKE_CLAUDE_STATUS_MODE answers `auth status` after a login scenario ran under FAKE_CLAUDE_MODE.
	const status = statuses[process.env.FAKE_CLAUDE_STATUS_MODE ?? mode] ?? statuses["status-loggedout"];
	process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
	process.exit(status.loggedIn ? 0 : 1);
}

if (group === "auth" && command === "logout" && mode === "logout-hang") {
	// Never exits: only a kill (deadline or abort) ends it.
	await new Promise(() => setInterval(() => {}, 1_000));
} else if (group === "auth" && command === "logout") {
	process.stdout.write("Successfully logged out from your Anthropic account.\n");
	process.exit(mode === "logout-fail" || process.env.FAKE_CLAUDE_LOGOUT_FAIL === "1" ? 1 : 0);
}

if (group !== "auth" || command !== "login") process.exit(2);

if (mode === "login-hang") process.on("SIGTERM", () => record({ sigterm: true }));
const terminalOutput = mode.endsWith("-terminal");
// An OSC 8 hyperlink, terminated by ST (`-terminal`) or BEL (`-bel`, what 2.1.306 prints even with NO_COLOR=1).
const osc8 = (url, end) => `\x1b]8;;${url}${end}${url}\x1b]8;;${end}`;
const manualUrl = terminalOutput
	? osc8(MANUAL_URL, "\x1b\\")
	: mode.endsWith("-bel")
		? osc8(MANUAL_URL, "\x07")
		: MANUAL_URL;
const successOutput = terminalOutput
	? "\x1b[32mLogin successful.\x1b[0m\r\n"
	: mode.endsWith("-wrong-prefix")
		? "\nError > Login successful.\n"
		: mode.endsWith("-inline") || mode.endsWith("-bel")
			? "Login successful.\n"
			: "\nLogin successful.\n";
process.stdout.write("Opening browser to sign in…\n");
// `-split`: 2.1.337 (SDK 0.3.337) prints the copy-code URL on its own line after the prompt (senpi#7173).
process.stdout.write(`If the browser didn't open, visit:${mode.endsWith("-split") ? "\n" : " "}${manualUrl}\n`);
if (process.env.BROWSER) spawnSync(process.env.BROWSER, [AUTOMATIC_URL], { stdio: "ignore" });
process.stdout.write("Paste code here if prompted > ");

if (mode === "login-hang") {
	setInterval(() => {}, 1 << 30);
} else if (mode.startsWith("login-auto") || mode === "login-exit1-success") {
	// FAKE_CLAUDE_BLOCK_ACCOUNT_RECORD occupies the account dir's record path, so senpi's record write fails.
	if (process.env.FAKE_CLAUDE_BLOCK_ACCOUNT_RECORD && process.env.CLAUDE_CONFIG_DIR)
		mkdirSync(join(process.env.CLAUDE_CONFIG_DIR, ".senpi-account.json"));
	process.stdout.write(successOutput);
	process.exit(mode === "login-exit1-success" ? 1 : 0);
} else if (mode === "login-org-denied") {
	process.stderr.write("OAuth login failed: cli_auth_login_org_not_allowed\n");
	process.exit(1);
} else if (mode === "login-no-code") {
	// 2.1.336: the browser redirect carried `error=access_denied&error_description=account_on_hold` and no code.
	process.stderr.write("OAuth login failed: No authorization code received\n");
	process.exit(1);
} else {
	const lines = createInterface({ input: process.stdin });
	lines.once("line", (line) => {
		record({ stdin: line });
		if (mode === "login-exit0-silent") process.exit(0);
		process.stdout.write(successOutput);
		process.exit(0);
	});
}
