import type { CustomMessage } from "./messages.ts";

export const STOP_RESUME_CUSTOM_TYPE = "session-resumed";

/** What a resume the user may not have seen asks before any cut-off call is repeated (senpi#7689). */
export const RESUME_REPEAT_RULE =
	"Report what was cut off, then apply this session's own rules before repeating anything: when they do not settle it, " +
	"repeat only calls that read, and ask the user before repeating any call that writes, sends, spends or changes " +
	"anything outside your own working directory.";

const DIRECTIVE =
	"<system-reminder>The user stopped the previous turn and has now resumed. Tool calls that the Stop interrupted show " +
	"an aborted result; they were not re-run and their side effects may be partial. Before repeating an aborted call " +
	"that writes, sends, spends or changes anything outside your working directory, check what it already did. Then " +
	"continue the work.</system-reminder>";

/** What a Resume continues: a person's Stop, an interrupted run, or a session the engine-turn cap paused (senpi#7138). */
export type ResumeCause = "stop" | "interrupted" | "engine_turn_cap";

/** A resume message's `details`: what it continues, and the held peer deliveries it carries (senpi#7628). */
export interface StopResumeDetails {
	readonly resumeCause?: ResumeCause;
	readonly folded_delivery_ids?: readonly string[];
}

export function stopResumeDirective(
	cause: ResumeCause = "stop",
): Pick<CustomMessage<StopResumeDetails>, "customType" | "content" | "display" | "details"> {
	// A person's go-ahead: it resets the engine-turn count (`resetsEngineTurnHistory`), as their message would.
	if (cause === "engine_turn_cap")
		return {
			customType: STOP_RESUME_CUSTOM_TYPE,
			content:
				"<system-reminder>Automatic turns were paused after the engine-turn limit, and the user has now resumed. " +
				"Answer any message that arrived while paused, then go on with what the user asked.</system-reminder>",
			display: false,
			details: { resumeCause: cause },
		};
	if (cause === "interrupted")
		return {
			customType: STOP_RESUME_CUSTOM_TYPE,
			content:
				"<system-reminder>The previous run was interrupted (a restart or a crash) and has now resumed. Interrupted " +
				"tool calls show an aborted result; they were not re-run and their side effects may be partial. If a message " +
				"from the user follows, read it first. " +
				RESUME_REPEAT_RULE +
				"</system-reminder>",
			display: false,
			details: { resumeCause: cause },
		};
	return { customType: STOP_RESUME_CUSTOM_TYPE, content: DIRECTIVE, display: false };
}
