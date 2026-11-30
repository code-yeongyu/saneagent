import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSessionServices } from "../../../src/core/agent-session-services.ts";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { ModelRuntime } from "../../../src/core/model-runtime.ts";
import { createConfigReloadHarness } from "../config-reload-harness.ts";

/**
 * senpi#7795: with `<agentDir>/models.json` a symlink, rewriting the link's target must reload the
 * session like a plain models.json does, so a model the rewrite adds is served without a restart.
 * Checked at the session-services level a reload rebuilds (as senpi#7645 does), not over a hosted engine.
 */
describe.skipIf(process.platform === "win32")(
	"a symlinked models.json reloads when its target changes (senpi#7795)",
	() => {
		const cleanups: Array<() => void> = [];
		afterEach(() => {
			vi.useRealTimers();
			for (const cleanup of cleanups.splice(0)) cleanup();
		});

		function workspace() {
			const root = realpathSync(mkdtempSync(join(tmpdir(), "senpi-7795-reload-")));
			cleanups.push(() => rmSync(root, { recursive: true, force: true }));
			const agentDir = join(root, "agent");
			const sharedDir = join(root, "shared");
			const cwd = join(root, "project");
			for (const dir of [agentDir, sharedDir, cwd]) mkdirSync(dir, { recursive: true });
			const target = join(sharedDir, "models.json");
			writeFileSync(target, JSON.stringify({ providers: {} }), { mode: 0o644 });
			symlinkSync(target, join(agentDir, "models.json"));
			return { agentDir, sharedDir, cwd, target };
		}

		const lateProvider = (models: unknown) =>
			JSON.stringify({
				providers: {
					"late-provider": {
						baseUrl: "https://late-provider.test/v1",
						api: "openai-completions",
						apiKey: "late-key",
						models,
					},
				},
			});

		const lateModel = {
			id: "late-model",
			name: "Late model",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 4096,
		};

		it("requests a reload for a rewritten target and the rebuilt services serve the new model", async () => {
			const { agentDir, sharedDir, cwd, target } = workspace();
			const modelRuntime = await ModelRuntime.create({
				credentials: AuthStorage.create(join(agentDir, "auth.json")),
				authPath: join(agentDir, "auth.json"),
				agentDir,
				modelsPath: join(agentDir, "models.json"),
			});
			vi.useFakeTimers();
			const reload = await createConfigReloadHarness(agentDir);
			cleanups.push(() => reload.harness.cleanup());

			writeFileSync(target, lateProvider([lateModel]));
			await reload.notify(sharedDir, "models.json");
			expect(reload.reloads).toEqual([true]);

			vi.useRealTimers();
			const services = await createAgentSessionServices({ cwd, agentDir, modelRuntime });
			expect(services.modelRegistry.find("late-provider", "late-model")?.id).toBe("late-model");
		});

		it("validates a rewritten target like a plain models.json and refuses an invalid one", async () => {
			const { agentDir, sharedDir, target } = workspace();
			vi.useFakeTimers();
			const reload = await createConfigReloadHarness(agentDir);
			cleanups.push(() => reload.harness.cleanup());

			writeFileSync(target, lateProvider("not-a-list"));
			await reload.notify(sharedDir, "models.json");
			expect(reload.reloads).toEqual([]);

			writeFileSync(target, lateProvider([lateModel]));
			await reload.notify(sharedDir, "models.json");
			expect(reload.reloads).toEqual([true]);
		});
	},
);
