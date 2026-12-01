import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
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
const DEFAULT_CLEANUP_TIMEOUT_MS = 2_000;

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
	readonly cleanupTimeoutMs?: number;
};

export type SubscriptionCatalogResult = {
	readonly models: readonly { readonly id: string; readonly label: string }[];
	readonly model: { readonly currentValue?: string | undefined; readonly values: readonly string[] };
	readonly thought_level: { readonly currentValue?: string | undefined; readonly values: readonly string[] };
};

export type SubscriptionTaskResult = {
	readonly model: string;
	readonly thought_level?: string;
	readonly text: string;
	readonly stopReason: string;
};

function signalChildGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
	try {
		if (process.platform === "win32" || child.pid === undefined) {
			child.kill(signal);
			return;
		}
		process.kill(-child.pid, signal);
	} catch (error) {
		if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH")) {
			throw error;
		}
	}
}

/** A fresh, tool-free official agent session; it never authenticates or proxies model traffic. */
export function runSubscriptionSession(
	input: SubscriptionSessionInput & { readonly task: SubscriptionTask },
): Promise<SubscriptionTaskResult>;
export function runSubscriptionSession(
	input: SubscriptionSessionInput & { readonly task?: undefined },
): Promise<SubscriptionCatalogResult>;
export function runSubscriptionSession(
	input: SubscriptionSessionInput,
): Promise<SubscriptionCatalogResult | SubscriptionTaskResult>;
export async function runSubscriptionSession(
	input: SubscriptionSessionInput,
): Promise<SubscriptionCatalogResult | SubscriptionTaskResult> {
	if (input.settings.enabled !== true) {
		throw new SubscriptionDelegationError("explicit global subscription opt-in is required");
	}
	const signal = input.signal
		? AbortSignal.any([input.signal, AbortSignal.timeout(600_000)])
		: AbortSignal.timeout(600_000);
	signal.throwIfAborted();
	const root = await mkdtemp(join(tmpdir(), "senpi-agy-delegation-"));
	let child: ChildProcessWithoutNullStreams | undefined;
	let closed = false;
	let exited: Promise<void> | undefined;
	let client: AcpClient | undefined;
	let sessionId: string | undefined;
	let activeThought: string | undefined;
	try {
		const workspace = prepareSessionWorkspace({
			rootDir: root,
			sessionKey: "delegation",
			systemPrompt: TASK_INSTRUCTIONS,
			projectCwd: root,
			tools: [],
		});
		const spawned = spawn(
			input.executable,
			["acp", "--agent", AGENT_NAME, "--process-per-session", "--include-default-customizations=false"],
			{
				cwd: workspace.dir,
				env: agyChildEnvironment(process.env),
				stdio: ["pipe", "pipe", "pipe"],
				detached: process.platform !== "win32",
				windowsHide: true,
			},
		);
		child = spawned;
		exited = new Promise<void>((resolve) => {
			spawned.once("close", () => {
				closed = true;
				resolve();
			});
		});
		let text = "";
		let drift = false;
		let prompting = false;
		const rpc = new AcpClient(spawned, {
			onUpdate: (notification) => {
				if (sessionId === undefined || notification.sessionId !== sessionId) return;
				const update = notification.update;
				if (prompting && update?.configOptions !== undefined && input.task) {
					const config = configSchema.safeParse(update.configOptions);
					if (!config.success) {
						drift = true;
						return;
					}
					const hasModel = config.data.some((opt) => opt.id === "model" || opt.category === "model");
					const hasThought = config.data.some(
						(opt) => opt.id === "thought_level" || opt.category === "thought_level",
					);
					const hasFullModelSnapshot = config.data.some(
						(opt) => (opt.id === "model" || opt.category === "model") && opt.options !== undefined,
					);
					const model = extractConfigOptionValues(config.data, "model").currentValue;
					const thought = extractConfigOptionValues(config.data, "thought_level").currentValue;
					if (
						(hasModel && model !== input.task.model) ||
						(hasThought && thought !== activeThought) ||
						(hasFullModelSnapshot && !hasThought && activeThought !== undefined) ||
						config.data.length === 0
					) {
						drift = true;
					}
				}
				if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
					text += update.content.text ?? "";
					if (text.length > 1_000_000) {
						drift = true;
						if (sessionId !== undefined) rpc.cancel(sessionId);
					}
				}
			},
			onServerRequest: (method) => {
				if (method === "session/request_permission") return { outcome: { outcome: "cancelled" } };
				throw new AcpRpcError(`Unsupported delegation request: ${method}`, -32601);
			},
		});
		client = rpc;
		const options = { signal, timeoutMs: 30_000 };
		const initialized = await rpc.initialize(options);
		if (
			!initialized.authMethods?.some((method) => method.id === "oauth-personal" || method.id === "oauth-business")
		) {
			throw new SubscriptionDelegationError("official ACP does not advertise account-backed access");
		}
		// session/new uses AGY's existing account. authenticate could initiate login and is never called.
		const session = sessionSchema.parse(
			await rpc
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
					const detail = error.message.trim();
					throw new SubscriptionDelegationError(
						detail.length > 0
							? `existing AGY account session unavailable (${detail}); sign in locally with agy, then retry`
							: "existing AGY account session unavailable; sign in locally with agy, then retry",
					);
				}),
		);
		sessionId = session.sessionId;
		// Config choices are the IDs accepted by set_config_option; legacy availableModels may use tier suffixes.
		const models = parseAgyAcpModels(undefined, session.configOptions);
		const modelOption = extractConfigOptionValues(session.configOptions, "model");
		const thoughtOption = extractConfigOptionValues(session.configOptions, "thought_level");
		const catalog: SubscriptionCatalogResult = { models, model: modelOption, thought_level: thoughtOption };
		if (input.task === undefined) return catalog;
		const task = input.task;
		if (!modelOption.values.includes(task.model)) {
			throw new SubscriptionDelegationError(`model is not account-eligible: ${task.model}`);
		}
		const modelReadback = readbackSchema.parse(await rpc.setConfigOption(sessionId, "model", task.model, options));
		if (extractConfigOptionValues(modelReadback.configOptions, "model").currentValue !== task.model) {
			throw new SubscriptionDelegationError("model readback mismatch");
		}
		activeThought = extractConfigOptionValues(modelReadback.configOptions, "thought_level").currentValue;
		if (task.thought_level !== undefined) {
			if (
				!extractConfigOptionValues(modelReadback.configOptions, "thought_level").values.includes(task.thought_level)
			) {
				throw new SubscriptionDelegationError(`unsupported thought_level: ${task.thought_level}`);
			}
			const readback = readbackSchema.parse(
				await rpc.setConfigOption(sessionId, "thought_level", task.thought_level, options),
			);
			if (
				extractConfigOptionValues(readback.configOptions, "model").currentValue !== task.model ||
				extractConfigOptionValues(readback.configOptions, "thought_level").currentValue !== task.thought_level
			) {
				throw new SubscriptionDelegationError("model/thought_level readback mismatch");
			}
			activeThought = task.thought_level;
		}
		prompting = true;
		const result = z
			.object({ stopReason: z.string() })
			.parse(await rpc.prompt(sessionId, [{ type: "text", text: task.task }], { signal }));
		if (drift) throw new SubscriptionDelegationError("session controls changed or output limit exceeded");
		if (result.stopReason !== "end_turn") {
			throw new SubscriptionDelegationError(`task did not complete: ${result.stopReason}`);
		}
		return {
			model: task.model,
			...(activeThought !== undefined ? { thought_level: activeThought } : {}),
			text,
			stopReason: result.stopReason,
		};
	} finally {
		if (sessionId !== undefined && client !== undefined && !client.closed) client.cancel(sessionId);
		if (child !== undefined && !closed) {
			const running = child;
			const cleanupTimeoutMs = Math.max(100, input.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS);
			const sigkillDelayMs = Math.max(50, Math.min(1_000, Math.floor(cleanupTimeoutMs / 2)));
			try {
				running.stdin.end();
			} catch {
				// Best-effort EOF before signalling child process group.
			}
			signalChildGroup(running, "SIGTERM");
			const killTimer = setTimeout(() => {
				if (running.exitCode === null && running.signalCode === null) {
					signalChildGroup(running, "SIGKILL");
				}
			}, sigkillDelayMs);
			killTimer.unref?.();
			let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
			const deadline = new Promise<void>((resolve) => {
				deadlineTimer = setTimeout(() => {
					if (running.exitCode === null && running.signalCode === null) {
						signalChildGroup(running, "SIGKILL");
						try {
							running.kill("SIGKILL");
						} catch {
							// Process already exited.
						}
					}
					running.stdin.destroy();
					running.stdout.destroy();
					running.stderr.destroy();
					running.unref();
					resolve();
				}, cleanupTimeoutMs);
				deadlineTimer.unref?.();
			});
			try {
				await Promise.race([exited, deadline]);
			} finally {
				clearTimeout(killTimer);
				if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
			}
		}
		await rm(root, { recursive: true, force: true });
	}
}
