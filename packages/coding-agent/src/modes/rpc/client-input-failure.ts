import { AgentBusyError } from "../../core/agent-busy-error.ts";
import { type ModelNotReadyCode, ModelNotReadyError } from "../../core/model-not-ready-error.ts";
import { AccountUsageLimitError } from "../../core/retry-fallback/usage-limit.ts";
import { SessionMovedAwayError } from "../../core/session-move/ownership.ts";
import { TurnConflictError } from "../../core/turn-conflict.ts";
import { UNKNOWN_COMMAND_CONFIRM_HINT, UnknownCommandError } from "../../core/unknown-command.ts";
import { ClientMessageIdConflict, type RpcClientInput } from "./client-admission-record.ts";
import type { ChainRefusal } from "./chain-admission.ts";
import { PreflightAbandonedError } from "./prompt-preflights.ts";
import {
	RPC_ERROR_NO_MODEL_SELECTED,
	RPC_ERROR_TURN_CONFLICT,
	RPC_ERROR_PROVIDER_CREDENTIALS_EXPIRED,
	RPC_ERROR_PROVIDER_CREDENTIALS_MISSING,
	RPC_ERROR_UNKNOWN_COMMAND,
} from "./rpc-types.ts";

export class ChainRefusedError extends Error {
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

/** The failed `response` a client input is answered with: the error's message and, for a typed refusal, its code. */
export function inputFailureRecord(command: RpcClientInput, error: unknown): object {
	const unknownCommand = error instanceof UnknownCommandError;
	return {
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
	};
}
