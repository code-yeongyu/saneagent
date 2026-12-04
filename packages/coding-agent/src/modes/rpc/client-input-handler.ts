import { AgentBusyError } from "../../core/agent-busy-error.ts";
import type { AgentSession, PromptDisposition, PromptOptions } from "../../core/agent-session.ts";
import { clientMessageIdentity } from "../../core/client-message-identity.ts";
import type { ConnectionOrigin } from "../../core/turn-origin.ts";
import { type ModelNotReadyCode, ModelNotReadyError } from "../../core/model-not-ready-error.ts";
import { AccountUsageLimitError } from "../../core/retry-fallback/usage-limit.ts";
import { SessionMovedAwayError } from "../../core/session-move/ownership.ts";
import { TurnConflictError } from "../../core/turn-conflict.ts";
import { UNKNOWN_COMMAND_CONFIRM_HINT, UnknownCommandError } from "../../core/unknown-command.ts";
import {
	type ClientMessageAdmission,
	ClientMessageIdConflict,
	type RpcClientInput,
} from "./client-admission-record.ts";
import { admitInputChain, type ChainRefusal } from "./chain-admission.ts";
import { ClientAdmissions } from "./client-admissions.ts";
import { clientInputContext } from "./client-message-events.ts";
import { PreflightAbandonedError, type PromptPreflights } from "./prompt-preflights.ts";
import {
	RPC_ERROR_NO_MODEL_SELECTED,
	RPC_ERROR_TURN_CONFLICT,
	RPC_ERROR_PROVIDER_CREDENTIALS_EXPIRED,
	RPC_ERROR_PROVIDER_CREDENTIALS_MISSING,
	RPC_ERROR_UNKNOWN_COMMAND,
} from "./rpc-types.ts";

class ChainRefusedError extends Error {
	readonly refusal: ChainRefusal;
	constructor(refusal: ChainRefusal) {
		super(refusal.message);
		this.name = "ChainRefusedError";
		this.refusal = refusal;
	}
}

/** The `prompt` refusal's `errorCode` for each reason a turn cannot start. */
const MODEL_NOT_READY_ERROR_CODES = {
	provider_credentials_missing: RPC_ERROR_PROVIDER_CREDENTIALS_MISSING,
	provider_credentials_expired: RPC_ERROR_PROVIDER_CREDENTIALS_EXPIRED,
	no_model_selected: RPC_ERROR_NO_MODEL_SELECTED,
} as const satisfies Record<ModelNotReadyCode, string>;

type PromptPathOptions = Pick<
	PromptOptions,
	| "streamingBehavior"
	| "expectedTurnId"
	| "thinkingLevel"
	| "sessionTitlePrompt"
	| "expandPromptTemplates"
	| "unknownCommandAsText"
	| "enqueueOrder"
	| "toolBarrier"
>;

type InputOutput = {
	readonly output: (record: object) => void;
	readonly promptCalls: Set<Promise<unknown>>;
	/** A host binding's unanswered preflights, which a draining generation can abandon (senpi#8061). */
	readonly preflights?: PromptPreflights;
};

/** The sending connection's declared role; a connection that never declared `interactive_user` is an agent's. */
type InputClient = { readonly interactiveUser: boolean; readonly connectionOrigin?: ConnectionOrigin };

/** The same admission path serves classic stdio, shared sessions, and worker sessions. */
export async function handleClientInput(
	session: AgentSession,
	command: RpcClientInput,
	io: InputOutput,
	client: InputClient = { interactiveUser: false },
): Promise<void> {
	try {
		// A thread call from another session is admitted against the user's count limit before anything of it is recorded.
		const admittedChain = admitInputChain(command.chainCount, session.settingsManager);
		if (admittedChain.kind === "refused") throw new ChainRefusedError(admittedChain.refusal);
		const chain = admittedChain.chainCount === undefined ? {} : { chainCount: admittedChain.chainCount };
		const admissions = ClientAdmissions.forSession(session);
		let disposition: PromptDisposition | undefined;
		let turnId: string | undefined;
		let responded = false;
		const respond = (admission: ClientMessageAdmission | undefined): void => {
			responded = true;
			const finalDisposition = admission?.disposition ?? disposition;
			const admittedTurnId = admission?.turnId ?? turnId;
			io.output({
				id: command.id,
				type: "response",
				command: command.type,
				success: true,
				data: {
					disposition: finalDisposition,
					...(admittedTurnId === undefined ? {} : { turnId: admittedTurnId }),
					...clientMessageIdentity(command),
					...(admission ? { admission } : {}),
					...(command.type === "prompt" && command.toolBarrier !== undefined
						? { toolBarrier: finalDisposition === "started" ? "armed" : "ignored" }
						: {}),
				},
			});
		};
		const admission = await clientInputContext.run(clientMessageIdentity(command), () =>
			admissions.admit(command, async (hooks) => {
				// A sealed file would refuse this input only when the turn writes it, after `prompt` was accepted (senpi#5889).
				const ownership = session.sessionManager.getOwnership();
				if (!ownership.writable)
					throw new SessionMovedAwayError(session.sessionManager.getSessionFile() ?? "", ownership);
				// `prompt` and `steer`/`follow_up { whenIdle: "start" }` share one path: the session decides
				// atomically whether the input starts a turn or joins the running one.
				const promptPath = (options: PromptPathOptions): Promise<PromptDisposition> => {
					const accepted = Promise.withResolvers<PromptDisposition>();
					let acceptedAdmission: ClientMessageAdmission | undefined;
					const cancel = new AbortController();
					let untrack = (): void => {};
					const answer = (next: PromptDisposition) => {
						// An abandoned preflight was already answered with its failure; it never answers again.
						if (cancel.signal.aborted) return;
						untrack();
						disposition = next;
						accepted.resolve(next);
						respond(acceptedAdmission);
					};
					const call = session
						.prompt(command.message, {
							...clientMessageIdentity(command),
							images: command.images,
							...options,
							signal: cancel.signal,
							source: "rpc",
							interactiveUser: client.interactiveUser,
							...(client.connectionOrigin === undefined ? {} : { connectionOrigin: client.connectionOrigin }),
							...chain,
							onQueuedInput: (prepared) => {
								hooks.queued(prepared);
								// Custody is recorded, but the engine cannot take the input or announce it yet.
								// A lost start race can also reach this hook after the started answer.
								if (!responded) {
									acceptedAdmission = hooks.accepted("queued");
									answer("queued");
								}
							},
							promptDisposition: (next) => {
								disposition = next;
								if (!responded && next !== "started") acceptedAdmission = hooks.accepted(next);
							},
							preflightResult: (succeeded) => {
								if (!responded && succeeded && disposition !== undefined && disposition !== "started")
									answer(disposition);
							},
							onTurnAdmitted: () => {
								// The epoch exists here, before agent.prompt emits the user message.
								turnId = session.currentTurnId;
								acceptedAdmission = hooks.accepted("started", turnId);
								answer("started");
							},
						})
						.catch((error: unknown) => {
							if (!responded) accepted.reject(error);
						});
					io.promptCalls.add(call);
					// A preflight that has not answered yet is what a draining host may abandon (senpi#8061).
					if (!responded && io.preflights !== undefined)
						untrack = io.preflights.track((abandoned) => {
							cancel.abort(abandoned);
							io.promptCalls.delete(call);
							accepted.reject(abandoned);
						});
					void call.finally(() => {
						io.promptCalls.delete(call);
						untrack();
					});
					return accepted.promise;
				};
				switch (command.type) {
					case "prompt": {
						if (
							command.thinkingLevel !== undefined &&
							session.isStreaming &&
							command.streamingBehavior !== undefined
						) {
							throw new Error(
								"Cannot set thinkingLevel on a queued prompt; set it after the current turn completes.",
							);
						}
						return promptPath({
							streamingBehavior: command.streamingBehavior,
							// The session checks it where the steer enters the queue, in the same step (senpi#5776).
							expectedTurnId: command.expectedTurnId,
							thinkingLevel: command.thinkingLevel,
							sessionTitlePrompt: command.sessionTitlePrompt,
							expandPromptTemplates: command.expandPromptTemplates,
							unknownCommandAsText: command.unknownCommandAsText,
							toolBarrier: command.toolBarrier,
						});
					}
					case "steer":
					case "follow_up": {
						if (command.whenIdle === "start")
							return promptPath({
								streamingBehavior: command.type === "steer" ? "steer" : "followUp",
								enqueueOrder: command.enqueueOrder,
								expectedTurnId: command.expectedTurnId,
							});
						const options = {
							...clientMessageIdentity(hooks.identity),
							enqueueOrder: command.enqueueOrder,
							// Checked where the input enters the queue, in the same step (senpi#5776).
							expectedTurnId: command.expectedTurnId,
							source: "rpc" as const,
							interactiveUser: client.interactiveUser,
							...(client.connectionOrigin === undefined ? {} : { connectionOrigin: client.connectionOrigin }),
							...chain,
							onQueuedInput: hooks.queued,
						};
						disposition =
							command.type === "steer"
								? await session.steer(command.message, command.images, options)
								: await session.followUp(command.message, command.images, options);
						hooks.accepted(disposition);
						return disposition;
					}
				}
			}),
		);
		if (!responded) respond(admission);
	} catch (error: unknown) {
		const unknownCommand = error instanceof UnknownCommandError;
		io.output({
			id: command.id,
			type: "response",
			command: command.type,
			success: false,
			error: unknownCommand
				? `${error.message} ${UNKNOWN_COMMAND_CONFIRM_HINT}`
				: error instanceof Error
					? error.message
					: String(error),
			...(error instanceof ClientMessageIdConflict ||
			error instanceof AgentBusyError ||
			error instanceof PreflightAbandonedError
				? { errorCode: error.code }
				: {}),
			...(error instanceof ModelNotReadyError
				? {
						errorCode: MODEL_NOT_READY_ERROR_CODES[error.code],
						...(error.provider === undefined ? {} : { errorData: { provider: error.provider } }),
					}
				: {}),
			...(error instanceof SessionMovedAwayError
				? { errorCode: error.code, errorData: { state: error.ownership.state } }
				: {}),
			...(error instanceof TurnConflictError
				? {
						errorCode: RPC_ERROR_TURN_CONFLICT,
						...(error.currentTurnId === undefined ? {} : { errorData: { currentTurnId: error.currentTurnId } }),
					}
				: {}),
			...(error instanceof AccountUsageLimitError
				? {
						errorCode: error.code,
						...(error.resetsAt === undefined ? {} : { errorData: { resetsAt: error.resetsAt } }),
					}
				: {}),
			...(error instanceof ChainRefusedError
				? { errorCode: error.refusal.errorCode, errorData: error.refusal.errorData }
				: {}),
			...(unknownCommand
				? {
						errorCode: RPC_ERROR_UNKNOWN_COMMAND,
						errorData: { command: error.command, suggestions: error.suggestions, reason: error.reason },
					}
				: {}),
		});
	}
}
