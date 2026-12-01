import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { AcpClient, AcpRpcError } from "./acp-client.ts";
import { AGENT_NAME } from "./constants.ts";
import { agyChildEnvironment } from "./environment.ts";
import { extractConfigOptionValues, parseAgyAcpModels } from "./models.ts";
import type { SubscriptionSettings } from "./subscription-settings.ts";
import { prepareSessionWorkspace } from "./workspace.ts";

const choiceSchema = z.object({ value: z.string(), name: z.string().optional() });
const configSchema = z.array(
	z.object({
		id: z.string(),
		category: z.string().optional(),
		currentValue: z.string().optional(),
		options: z.array(choiceSchema).optional(),
	}),
);
const sessionSchema = z.object({
	sessionId: z.string().min(1),
	models: z
		.object({
			availableModels: z.array(z.object({ modelId: z.string(), name: z.string().optional() })).optional(),
		})
		.optional(),
	configOptions: configSchema,
});
const readbackSchema = z.object({ configOptions: configSchema });
const TASK_INSTRUCTIONS = "Complete the supplied task using only the supplied context. No tools are available.";

export class SubscriptionDelegationError extends Error {
	readonly reason: string;

	constructor(reason: string) {
		super(`Antigravity subscription delegation: ${reason}`);
		this.name = "SubscriptionDelegationError";
		this.reason = reason;
	}
}

export type SubscriptionTask = {
	readonly task: string;
	readonly model: string;
	readonly thought_level?: string;
};

export type SubscriptionSessionInput = {
	readonly executable: string;
	readonly settings: SubscriptionSettings;
	readonly signal?: AbortSignal;
	readonly task?: SubscriptionTask;
};

/** A fresh, tool-free official agent session; it never authenticates or proxies model traffic. */
export async function runSubscriptionSession(input: SubscriptionSessionInput) {
	if (input.settings.enabled !== true) {
		throw new SubscriptionDelegationError("explicit global subscription opt-in is required");
	}
	const signal = input.signal
		? AbortSignal.any([input.signal, AbortSignal.timeout(600_000)])
		: AbortSignal.timeout(600_000);
	signal.throwIfAborted();
	const root = await mkdtemp(join(tmpdir(), "senpi-agy-delegation-"));
	const workspace = prepareSessionWorkspace({
		rootDir: root,
		sessionKey: "delegation",
		systemPrompt: TASK_INSTRUCTIONS,
		projectCwd: root,
		tools: [],
	});
	const child = spawn(
		input.executable,
		["acp", "--agent", AGENT_NAME, "--process-per-session", "--include-default-customizations=false"],
		{
			cwd: workspace.dir,
			env: agyChildEnvironment(process.env),
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		},
	);
	const exited = new Promise<void>((resolve) => {
		child.once("close", () => resolve());
	});
	let text = "";
	let sessionId: string | undefined;
	let drift = false;
	let prompting = false;
	const client = new AcpClient(child, {
		onUpdate: (notification) => {
			if (sessionId === undefined || notification.sessionId !== sessionId) return;
			const update = notification.update;
			if (prompting && update?.configOptions !== undefined && input.task) {
				const config = configSchema.safeParse(update.configOptions);
				if (!config.success) {
					drift = true;
					return;
				}
				const model = extractConfigOptionValues(config.data, "model").currentValue;
				const thought = extractConfigOptionValues(config.data, "thought_level").currentValue;
				if (
					(model !== undefined && model !== input.task.model) ||
					(input.task.thought_level !== undefined && thought !== undefined && thought !== input.task.thought_level)
				)
					drift = true;
			}
			if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
				text += update.content.text ?? "";
				if (text.length > 1_000_000) {
					drift = true;
					if (sessionId !== undefined) client.cancel(sessionId);
				}
			}
		},
		onServerRequest: (method) => {
			if (method === "session/request_permission") return { outcome: { outcome: "cancelled" } };
			throw new AcpRpcError(`Unsupported delegation request: ${method}`, -32601);
		},
	});
	const options = { signal, timeoutMs: 30_000 };
	try {
		const initialized = await client.initialize(options);
		if (
			!initialized.authMethods?.some((method) => method.id === "oauth-personal" || method.id === "oauth-business")
		) {
			throw new SubscriptionDelegationError("official ACP does not advertise account-backed access");
		}
		// session/new uses AGY's existing account. authenticate could initiate login and is never called.
		const session = sessionSchema.parse(
			await client
				.newSession(
					{
						cwd: workspace.dir,
						mcpServers: [],
						systemPromptAppend: TASK_INSTRUCTIONS,
					},
					options,
				)
				.catch((error: unknown) => {
					if (!(error instanceof AcpRpcError)) throw error;
					throw new SubscriptionDelegationError(
						"existing AGY account session unavailable; sign in locally with agy, then retry",
					);
				}),
		);
		sessionId = session.sessionId;
		// Config choices are the IDs accepted by set_config_option; legacy availableModels may use tier suffixes.
		const models = parseAgyAcpModels(undefined, session.configOptions);
		const modelOption = extractConfigOptionValues(session.configOptions, "model");
		const thoughtOption = extractConfigOptionValues(session.configOptions, "thought_level");
		const catalog = { models, model: modelOption, thought_level: thoughtOption };
		if (input.task === undefined) return catalog;
		const task = input.task;
		if (!modelOption.values.includes(task.model)) {
			throw new SubscriptionDelegationError(`model is not account-eligible: ${task.model}`);
		}
		const modelReadback = readbackSchema.parse(await client.setConfigOption(sessionId, "model", task.model, options));
		if (extractConfigOptionValues(modelReadback.configOptions, "model").currentValue !== task.model) {
			throw new SubscriptionDelegationError("model readback mismatch");
		}
		if (task.thought_level !== undefined) {
			if (
				!extractConfigOptionValues(modelReadback.configOptions, "thought_level").values.includes(task.thought_level)
			) {
				throw new SubscriptionDelegationError(`unsupported thought_level: ${task.thought_level}`);
			}
			const readback = readbackSchema.parse(
				await client.setConfigOption(sessionId, "thought_level", task.thought_level, options),
			);
			if (
				extractConfigOptionValues(readback.configOptions, "model").currentValue !== task.model ||
				extractConfigOptionValues(readback.configOptions, "thought_level").currentValue !== task.thought_level
			) {
				throw new SubscriptionDelegationError("model/thought_level readback mismatch");
			}
		}
		prompting = true;
		const result = z
			.object({ stopReason: z.string() })
			.parse(await client.prompt(sessionId, [{ type: "text", text: task.task }], { signal }));
		if (drift) throw new SubscriptionDelegationError("session controls changed or output limit exceeded");
		if (result.stopReason !== "end_turn") {
			throw new SubscriptionDelegationError(`task did not complete: ${result.stopReason}`);
		}
		return {
			...catalog,
			model: task.model,
			...(task.thought_level !== undefined ? { thought_level: task.thought_level } : {}),
			text,
			stopReason: result.stopReason,
		};
	} finally {
		if (sessionId !== undefined && !client.closed) client.cancel(sessionId);
		child.kill("SIGTERM");
		const killTimer = setTimeout(() => child.kill("SIGKILL"), 1_000);
		try {
			await exited;
		} finally {
			clearTimeout(killTimer);
			await rm(root, { recursive: true, force: true });
		}
	}
}
