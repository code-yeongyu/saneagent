/**
 * Lane L4 (C17) resolution contract for the upstream sync: the built-in tools adopt upstream's
 * renderer split, while keeping the fork execute-path surfaces no other suite owns (bash timeout
 * validation, bash callback hardening, write update/no-op results) and the env-gated
 * `getExperimentalToolSampling` helper. Strict-prefer sampling is owned by
 * builtin-tool-strict-mode.test.ts, policy-before-I/O by filesystem-policy.test.ts, the read
 * `local://` guard by read-tool-local-uri.test.ts, and the write add patch by tools.test.ts. The bash
 * prompt snippet is pinned to the shared system-prompt contribution object, not to its wording.
 *
 * Every assertion here is on a machine-consumed value: a sampling descriptor, a thrown error
 * message the model sees, a unified patch, or bytes on disk. Failures are observed through the
 * promise the tool returns and through re-reading the file, never through a timer.
 */

import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getExperimentalToolSampling } from "../src/core/experimental.ts";
import type { ExtensionContext, ExtensionToolContext } from "../src/core/extensions/types.ts";
import { bashToolSystemPromptContribution, createBashToolDefinition } from "../src/core/tools/bash.ts";
import { createAllToolDefinitions, type ToolName } from "../src/core/tools/index.ts";
import { createWriteToolDefinition } from "../src/core/tools/write.ts";

const STRICT_PREFER = { type: "json_schema", strict: "prefer" } as const;
const STRICT_TOOLS = ["read", "bash", "powershell", "edit", "write"] as const satisfies readonly ToolName[];
const UNCONSTRAINED_TOOLS = ["grep", "find", "ls"] as const satisfies readonly ToolName[];

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

/** The built-in tools resolve `ctx?.cwd || cwd`, so an empty context exercises the creation-time cwd. */
const NO_CTX = {} as ExtensionContext;

/**
 * Bash is the exception: a truthy ctx makes resolveSpawnContext read `ctx.sessionManager` (a
 * required ExtensionContext field, used for the PI_* session env) before running the command, so
 * `{}` is not a legal ctx there. The bash tests pass the legal `undefined` ctx instead, which
 * exercises the same `ctx?.cwd || cwd` creation-time fallback (bash.ts). Provenance: this behavior
 * is identical at the fork baseline and at upstream cf09b5ce1 — recorded in $E/decisions.md.
 */

/** Body lines of a unified patch, split by their leading marker. */
function patchLines(patch: string): { added: string[]; removed: string[] } {
	const lines = patch.split("\n");
	const bodyStart = lines.findIndex((line) => line.startsWith("@@"));
	const body = bodyStart === -1 ? [] : lines.slice(bodyStart + 1);
	return {
		added: body.filter((line) => line.startsWith("+")).map((line) => line.slice(1)),
		removed: body.filter((line) => line.startsWith("-")).map((line) => line.slice(1)),
	};
}

afterEach(() => {
	vi.unstubAllEnvs();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("built-in tool sampling after the upstream sync", () => {
	it("keeps getExperimentalToolSampling env-gated instead of folding it into the built-in default", () => {
		vi.stubEnv("SENPI_EXPERIMENTAL", undefined);
		vi.stubEnv("PI_EXPERIMENTAL", undefined);
		expect(getExperimentalToolSampling()).toBeUndefined();

		vi.stubEnv("PI_EXPERIMENTAL", "1");
		expect(getExperimentalToolSampling()).toEqual(STRICT_PREFER);
	});

	it("still exposes a renderer pair for every built-in tool after the renderers/* split", () => {
		const definitions = createAllToolDefinitions(process.cwd());
		for (const name of [...STRICT_TOOLS, ...UNCONSTRAINED_TOOLS]) {
			expect(typeof definitions[name].renderCall).toBe("function");
			expect(typeof definitions[name].renderResult).toBe("function");
		}
	});

	it("gives the bash tool definition the shared system-prompt snippet", () => {
		expect(createBashToolDefinition("/workspace").promptSnippet).toBe(bashToolSystemPromptContribution.snippet);
	});
});

describe("invalid arguments fail before touching the filesystem", () => {
	it("rejects a bash call with a non-positive timeout without spawning a shell", async () => {
		const cwd = createTempDir("senpi-l4-bash-invalid-");
		const marker = join(cwd, "should-not-exist.txt");
		const bash = createBashToolDefinition(cwd);

		await expect(
			bash.execute(
				"call-5",
				{ command: `touch ${JSON.stringify(marker)}`, timeout: 0 },
				undefined,
				undefined,
				// no session environment: runtime treats an absent ctx as plain cwd execution (guard provenance: bash.ts ctx?)
				undefined as unknown as ExtensionToolContext,
			),
		).rejects.toThrow("Invalid timeout");
		expect(existsSync(marker)).toBe(false);
	});
});

describe("bash output callback failures settle the tool promise", () => {
	it("surfaces a streaming onUpdate rejection as the tool error instead of an uncaught exception", async () => {
		const cwd = createTempDir("senpi-l4-bash-callback-");
		const bash = createBashToolDefinition(cwd);
		const callbackError = new Error("update sink exploded");
		let updates = 0;

		// The first onUpdate is the synchronous empty priming call; the throw goes on the first
		// call that carries streamed output, which is the exact seam the fork hardened.
		const onUpdate = () => {
			updates++;
			if (updates > 1) throw callbackError;
		};

		const error = await bash
			.execute(
				"call-6",
				{ command: "printf 'streamed-output\\n'" },
				undefined,
				onUpdate,
				undefined as unknown as ExtensionToolContext,
			)
			.then(
				() => undefined,
				(reason: unknown) => reason,
			);

		expect(error).toBe(callbackError);
		expect(updates).toBeGreaterThan(1);
	});
});

describe("write results carry reproducible file-change patches", () => {
	it("reports an update whose patch matches the real before/after bytes", async () => {
		const cwd = createTempDir("senpi-l4-write-update-");
		const target = join(cwd, "changed.txt");
		const before = "one\ntwo\n";
		const after = "one\nTWO\n";
		writeFileSync(target, before, "utf-8");
		const write = createWriteToolDefinition(cwd);

		const result = await write.execute(
			"call-8",
			{ path: target, content: after },
			undefined,
			undefined,
			NO_CTX as ExtensionToolContext,
		);

		expect(result.details?.operation).toBe("update");
		expect(readFileSync(target, "utf-8")).toBe(after);

		const { added, removed } = patchLines(result.details?.patch ?? "");
		expect(removed).toEqual(["two"]);
		expect(added).toEqual(["TWO"]);
	});

	it("returns no details when a rewrite does not change the bytes", async () => {
		const cwd = createTempDir("senpi-l4-write-noop-");
		const target = join(cwd, "same.txt");
		writeFileSync(target, "identical\n", "utf-8");
		const write = createWriteToolDefinition(cwd);

		const result = await write.execute(
			"call-9",
			{ path: target, content: "identical\n" },
			undefined,
			undefined,
			NO_CTX as ExtensionToolContext,
		);

		expect(result.details).toBeUndefined();
		expect(readFileSync(target, "utf-8")).toBe("identical\n");
	});
});
