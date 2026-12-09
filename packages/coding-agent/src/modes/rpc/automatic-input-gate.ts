import type { AgentSession } from "../../core/agent-session.ts";
import { movedAwayError } from "../../core/session-move/ownership.ts";
import { INTERACTIVE_USER_CAPABILITY, PERSON_INPUTS_CAPABILITY } from "./custom-capability.ts";
import type { RpcInputOrigin } from "./rpc-session-command-types.ts";

export const ORIGIN_NOT_PERMITTED_CODE = "origin_not_permitted";
export const ORIGIN_NOT_PERMITTED =
	'origin_not_permitted: declare person_inputs with set_client_info before marking input origin "person"';

type InputCommand = {
	readonly id?: string;
	readonly type: "prompt" | "steer" | "follow_up";
	readonly message: string;
	readonly expectedTurnId?: string;
};

/**
 * Whether one `prompt` / `steer` / `follow_up` is a person's: all input of an `interactive_user` connection, and input a
 * `person_inputs` connection marks `origin: "person"`. Undefined when the connection may not mark it: the command is
 * refused, never quietly treated as automatic.
 */
export function personInput(
	origin: RpcInputOrigin | undefined,
	hasRole: (role: string) => boolean,
): boolean | undefined {
	if (hasRole(INTERACTIVE_USER_CAPABILITY)) return true;
	if (origin === undefined) return false;
	return hasRole(PERSON_INPUTS_CAPABILITY) ? true : undefined;
}

/**
 * Input from a connection that never declared `interactive_user` is automatic (senpi#3811 design 4.4): while the
 * user's Stop or a parent's run hold is live it is kept as a notice and does not release the pause. An `unattended`
 * hold alone keeps #3860's behavior, so clients that predate the role still resume an unattended open.
 */
export function holdAutomaticInput(session: AgentSession, command: InputCommand, interactiveUser: boolean): boolean {
	// A notice is delivered in a later turn, which a steer that names its turn must never reach: the session refuses it.
	if (interactiveUser || command.expectedTurnId !== undefined) return false;
	// A session this process no longer owns could only fail the notice at delivery: the input goes on to admission,
	// which refuses it with `session_moved_away` now (senpi#5922).
	if (movedAwayError(session.sessionManager) !== undefined) return false;
	return session.noteAutomaticInput(command.message);
}

/** Whether `holdAutomaticInput` would keep this connection's input as a notice right now, without storing anything. */
export function automaticInputWouldBeHeld(session: AgentSession, interactiveUser: boolean): boolean {
	return !interactiveUser && session.automaticInputHoldLive();
}
