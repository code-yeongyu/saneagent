import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveJuliaRunnerPath } from "../src/kernels/jl/kernel.ts";
import { resolveJsWorkerEntryUrl } from "../src/kernels/js/context-manager.ts";
import { resolveInlineWorkerEntryUrl } from "../src/kernels/js/inline-worker.ts";
import { resolvePythonPreludePath } from "../src/kernels/py/transport.ts";
import { resolveRubyRunnerPath } from "../src/kernels/rb/kernel.ts";

let tempDir: string | undefined;

afterEach(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
		tempDir = undefined;
	}
});

function setupRunner(relativePath: string): {
	executablePath: string;
	localPath: string;
	sidecarPath: string;
} {
	tempDir = mkdtempSync(join(tmpdir(), "senpi-codemode-runner-"));
	const executablePath = join(tempDir, "pi", "pi");
	const sidecarPath = join(tempDir, "pi", "node_modules", "@code-yeongyu", "senpi-codemode", "src", relativePath);
	mkdirSync(join(sidecarPath, ".."), { recursive: true });
	writeFileSync(sidecarPath, "runner");
	return {
		executablePath,
		localPath: join(tempDir, "$bunfs", relativePath.split("/").at(-1) ?? "runner"),
		sidecarPath,
	};
}

describe("compiled codemode runner paths", () => {
	type SidecarResolver = (options: { bunVersion: string; executablePath: string; localPath: string }) => string;

	for (const { name, relativePath, resolve } of [
		{
			name: "resolves the Ruby runner from the executable sidecar",
			relativePath: join("kernels", "rb", "runner.rb"),
			resolve: resolveRubyRunnerPath,
		},
		{
			name: "resolves the Julia runner from the executable sidecar",
			relativePath: join("kernels", "jl", "runner.jl"),
			resolve: resolveJuliaRunnerPath,
		},
		{
			name: "resolves the Python prelude from the executable sidecar",
			relativePath: join("kernels", "py", "prelude.py"),
			resolve: resolvePythonPreludePath,
		},
		{
			name: "resolves the JavaScript worker entry from the executable sidecar",
			relativePath: join("kernels", "js", "worker-entry.js"),
			resolve: (options) => resolveJsWorkerEntryUrl(options).pathname,
		},
		{
			name: "resolves the inline JavaScript worker entry from the executable sidecar",
			relativePath: join("kernels", "js", "inline-worker-entry.js"),
			resolve: (options) => resolveInlineWorkerEntryUrl(options).pathname,
		},
	] satisfies ReadonlyArray<{ name: string; relativePath: string; resolve: SidecarResolver }>) {
		it(name, () => {
			const fixture = setupRunner(relativePath);

			expect(
				resolve({
					bunVersion: "1.3.14",
					executablePath: fixture.executablePath,
					localPath: fixture.localPath,
				}),
			).toBe(fixture.sidecarPath);
		});
	}

	it("preserves the local runner path outside compiled binaries", () => {
		tempDir = mkdtempSync(join(tmpdir(), "senpi-codemode-runner-"));
		const localPath = join(tempDir, "runner.rb");
		writeFileSync(localPath, "runner");

		expect(
			resolveRubyRunnerPath({
				bunVersion: undefined,
				executablePath: join(tempDir, "pi"),
				localPath,
			}),
		).toBe(localPath);
	});
});
