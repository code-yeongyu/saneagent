import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const packageDir = join(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
	exports: Record<string, { types?: string; import?: string }>;
};

/**
 * The engine contracts embedders depend on (senpi#7691), by entry. Each name is a runtime value the entry must export;
 * removing or renaming one is a breaking change for embedders and fails here.
 */
const CONTRACTS: Record<string, { source: string; values: readonly string[] }> = {
	"./mcp": {
		source: "../src/contracts/mcp.ts",
		values: ["validateMcpServerDeclaration", "loadMcpConfig", "getMcpService"],
	},
	"./extension-host": {
		source: "../src/contracts/extension-host.ts",
		values: [
			"loadExtensionFromFactory",
			"EXTENSION_EVENTS_PLANE",
			"serveExtensionEvents",
			"createLooplessHandScopes",
			"BUILTIN_SLASH_COMMANDS",
			"BUILTIN_EXTENSION_COMMAND_NAMES",
			"ToolSearchService",
			"createAskUserTool",
		],
	},
	"./redaction": {
		source: "../src/contracts/redaction.ts",
		values: ["redactSensitiveOutput", "redactSensitiveTokenValues"],
	},
	"./rpc-protocol": {
		source: "../src/contracts/rpc-protocol.ts",
		values: [
			"RPC_METHOD_CLASS",
			"describeRpcMethodClasses",
			"connectAuthenticatedRpcSocket",
			"ClientOccupancy",
			"toJsonEvent",
			"STOP_WAIT_BUDGET_MS",
			"DEFAULT_STOP_TIMEOUT_MS",
			"SIGKILL_GRACE_MS",
			"CHILD_STOP_TIMEOUT_MS",
			"CHILD_KILL_EXIT_TIMEOUT_MS",
			"childStalledStopMaxMs",
		],
	},
	"./hook-state": { source: "../src/contracts/hook-state.ts", values: ["FileHookStateStorage"] },
	"./model-config": { source: "../src/contracts/model-config.ts", values: ["ModelConfig", "composeModelProvider"] },
	"./cli-routing": {
		source: "../src/contracts/cli-routing.ts",
		values: [
			"CONFIG_COMMAND_ARGV",
			"HOST_COMMAND_ARGV",
			"SCHEDULE_COMMAND_ARGV",
			"isPackageCommandArgv",
			"PACKAGE_COMMANDS",
			"PACKAGE_COMMAND_ALIAS",
			"isModelsDiscoverCommand",
			"isAuthCommandHelp",
			"ENTRY_DISPATCH_ARGV",
		],
	},
	"./host-launch": {
		source: "../src/contracts/host-launch.ts",
		values: [
			"loadHostLaunchSpec",
			"DEFAULT_HOST_LAUNCH_SPEC",
			"hostLaunchProfile",
			"socketHostLaunchProfile",
			"computeRuntimeBuildId",
			"resolveHostChildLaunch",
		],
	},
	"./host-shutdown-reason": {
		source: "../src/contracts/host-shutdown-reason.ts",
		values: ["hostShutdownReason"],
	},
	"./credential-accounts": {
		source: "../src/contracts/credential-accounts.ts",
		values: ["getCredentialAccounts", "CredentialSlotRepository"],
	},
};

describe("embedder contract entries (senpi#7691)", () => {
	for (const [subpath, contract] of Object.entries(CONTRACTS)) {
		const name = subpath.slice(2);
		it(`#given ${subpath} #then the manifest publishes it as a bundle entry with declarations`, () => {
			expect(manifest.exports[subpath]).toEqual({
				types: `./dist/contracts/${name}.d.ts`,
				import: `./dist/bundle/${name}.js`,
			});
		});
		it(`#given ${subpath} #then every documented contract is exported as a value`, async () => {
			const module = (await import(contract.source)) as Record<string, unknown>;
			for (const value of contract.values) expect(module[value], `${subpath} ${value}`).toBeDefined();
		});
	}
});
