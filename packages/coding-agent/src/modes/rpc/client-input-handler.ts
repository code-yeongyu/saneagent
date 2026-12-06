import type { AgentSession, PromptDisposition, PromptOptions } from "../../core/agent-session.ts";
import { clientMessageIdentity } from "../../core/client-message-identity.ts";
import type { ConnectionOrigin } from "../../core/turn-origin.ts";
import { SessionMovedAwayError } from "../../core/session-move/ownership.ts";
import { clientFacingIdentity, type ClientMessageAdmission, type RpcClientInput } from "./client-admission-record.ts";
import { admitInputChain } from "./chain-admission.ts";
import { ClientAdmissions } from "./client-admissions.ts";
import { ChainRefusedError, inputFailureRecord } from "./client-input-failure.ts";
import { clientInputContext } from "./client-message-events.ts";
import type { PromptPreflights } from "./prompt-preflights.ts";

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

/** Whether an input was answered, and its cancellation: one per input, from its acknowledgement on. */
type InputLifetime = { responded: boolean; readonly signal: AbortSignal; readonly untrack: () => void };

/**
 * The same admission path serves classic stdio, shared sessions, and worker sessions. An input that may start a turn is
 * one preflight from its acknowledgement until it is answered, admission included (the ledger's history read, the
 * header save): a draining host that abandons it gets its failure answered at once and this call settled, and an
 * admission that resumes later never reaches the session (senpi#8061).
 */
export async function handleClientInput(
	session: AgentSession,
	command: RpcClientInput,
	io: InputOutput,
	client: InputClient = { interactiveUser: false },
): Promise<void> {
	const cancel = new AbortController();
	const abandoned = Promise.withResolvers<void>();
	const lifetime: InputLifetime = { responded: false, signal: cancel.signal, untrack: () => untrack() };
	const fail = (error: unknown): void => {
		if (lifetime.responded) return;
		lifetime.responded = true;
		io.output(inputFailureRecord(command, error));
	};
	const startsTurn = command.type === "prompt" || command.whenIdle === "start";
	const untrack =
		startsTurn && io.preflights !== undefined
			? io.preflights.track((error) => {
					cancel.abort(error);
					abandoned.resolve();
				})
			: () => {};
	const admitted = admitClientInput(session, command, { ...io, lifetime }, client)
		.catch((error: unknown) => {
			if (!cancel.signal.aborted) fail(error);
		})
		.finally(untrack);
	await Promise.race([admitted, abandoned.promise]);
	// Answered here, in the input's own request context, so the failure reaches the client that sent it.
	if (cancel.signal.aborted) fail(cancel.signal.reason);
}

async function admitClientInput(
	session: AgentSession,
	command: RpcClientInput,
	io: InputOutput & { readonly lifetime: InputLifetime },
	client: InputClient,
): Promise<void> {
	const { lifetime } = io;
	// A thread call from another session is admitted against the user's count limit before anything of it is recorded.
	const admittedChain = admitInputChain(command.chainCount, session.settingsManager);
	if (admittedChain.kind === "refused") throw new ChainRefusedError(admittedChain.refusal);
	const chain = admittedChain.chainCount === undefined ? {} : { chainCount: admittedChain.chainCount };
	const admissions = ClientAdmissions.forSession(session);
	let disposition: PromptDisposition | undefined;
	let turnId: string | undefined;
	const respond = (admission: ClientMessageAdmission | undefined): void => {
		if (lifetime.responded || lifetime.signal.aborted) return;
		lifetime.responded = true;
		lifetime.untrack();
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
				...clientFacingIdentity(clientMessageIdentity(command)),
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
				// An admission that resumed after its input was abandoned reaches no session (senpi#8061).
				if (lifetime.signal.aborted) return Promise.reject(lifetime.signal.reason);
				const accepted = Promise.withResolvers<PromptDisposition>();
				let acceptedAdmission: ClientMessageAdmission | undefined;
				const answer = (next: PromptDisposition) => {
					// An abandoned preflight was already answered with its failure; it never answers again.
					if (lifetime.signal.aborted) return;
					disposition = next;
					accepted.resolve(next);
					respond(acceptedAdmission);
				};
				const call = session
					.prompt(command.message, {
						...clientMessageIdentity(hooks.identity),
						images: command.images,
						...options,
						signal: lifetime.signal,
						source: "rpc",
						interactiveUser: client.interactiveUser,
						...(client.connectionOrigin === undefined ? {} : { connectionOrigin: client.connectionOrigin }),
						...chain,
						onQueuedInput: (prepared) => {
							hooks.queued(prepared);
							// Custody is recorded, but the engine cannot take the input or announce it yet.
							// A lost start race can also reach this hook after the started answer.
							if (!lifetime.responded) {
								acceptedAdmission = hooks.accepted("queued");
								answer("queued");
							}
						},
						promptDisposition: (next) => {
							disposition = next;
							if (!lifetime.responded && next !== "started") acceptedAdmission = hooks.accepted(next);
						},
						preflightResult: (succeeded) => {
							if (!lifetime.responded && succeeded && disposition !== undefined && disposition !== "started")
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
						if (!lifetime.responded) accepted.reject(error);
					});
				io.promptCalls.add(call);
				// An abandoned preflight leaves the host's prompt bookkeeping even while an await it cannot leave holds it.
				const release = (): void => {
					io.promptCalls.delete(call);
				};
				lifetime.signal.addEventListener("abort", release, { once: true });
				void call.finally(() => {
					release();
					lifetime.signal.removeEventListener("abort", release);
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
	respond(admission);
}
