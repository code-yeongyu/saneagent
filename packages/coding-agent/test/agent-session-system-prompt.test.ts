import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { catalogModel } from "../../ai/test/catalog-model.ts";

describe("AgentSession CLI system prompt overrides", () => {
	let tempDir: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-system-prompt-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	async function createSessionWithPromptOverrides(overrides: {
		systemPrompt?: string;
		appendSystemPrompt?: string[];
	}): Promise<AgentSession> {
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const sessionManager = SessionManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			...overrides,
		});
		await resourceLoader.reload();

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model: catalogModel("anthropic", "anthropic-messages"),
			settingsManager,
			sessionManager,
			resourceLoader,
		});
		return session;
	}

	it("uses the CLI-provided system prompt instead of the generated base prompt", async () => {
		const session = await createSessionWithPromptOverrides({
			systemPrompt: "CLI override system prompt.",
			appendSystemPrompt: ["First CLI append.", "Second CLI append."],
		});

		// The eval-only routing guidance is appended after the override because it is
		// operational fact, not prompt content: without it the model cannot learn the
		// `tool.<name>(...)` form for tools it can no longer call directly. The override
		// still fully replaces the GENERATED base prompt, which is what this pins.
		expect(
			session.systemPrompt.startsWith("CLI override system prompt.\n\nFirst CLI append.\n\nSecond CLI append."),
		).toBe(true);
		expect(session.systemPrompt).not.toContain("You are senpi, a coding agent.");

		session.dispose();
	});

	it("appends CLI append-system prompts to the generated base prompt", async () => {
		const session = await createSessionWithPromptOverrides({
			appendSystemPrompt: ["First CLI append.", "Second CLI append."],
		});

		expect(session.systemPrompt).toContain("You are senpi, a coding agent.");
		// senpi#2093: cwd travels in the environment-context message, not the prompt.
		expect(session.systemPrompt).not.toContain("Current working directory:");
		expect(session.systemPrompt).toContain("\n\nFirst CLI append.\n\nSecond CLI append.");

		session.dispose();
	});
});
