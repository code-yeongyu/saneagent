import type { LoopGuardDetection } from "./detectors.ts";
import { BLOCK_NOTICE_THRESHOLD, HARD_STOP_BLOCK_THRESHOLD } from "./policy.ts";
import type { ToolCallRecord } from "./tracker.ts";

export type LoopEscalationDecision =
	| { readonly kind: "allow" }
	| { readonly kind: "block"; readonly toolName: string; readonly blockedCallCount: number }
	| {
			readonly kind: "hardStop";
			readonly toolName: string;
			readonly blockedCallCount: number;
			readonly announce: boolean;
	  };

type EscalatingDetection = Extract<LoopGuardDetection, { kind: "identical" | "discovery" }>;

interface LoopEpisode {
	kind: EscalatingDetection["kind"];
	fingerprint: string;
	toolName: string;
	admittedNoticeCount: number;
	blockedCallCount: number;
	hardStopAnnounced: boolean;
}

const ALLOW_DECISION = { kind: "allow" } as const;

export class LoopEscalation {
	private readonly episodes = new Map<EscalatingDetection["kind"], LoopEpisode>();
	private readonly blockAttempts = new Map<string, LoopEpisode>();

	observeAttempt(toolCallId: string, record: ToolCallRecord): boolean {
		let armedEpisode: LoopEpisode | undefined;
		let patternChanged = false;
		this.blockAttempts.delete(toolCallId);
		for (const [kind, episode] of this.episodes) {
			const matches =
				episode.fingerprint === record.signature ||
				(kind === "discovery" && episode.toolName === record.toolName && record.argsJson === "{}");
			if (!matches) {
				this.episodes.delete(kind);
				patternChanged ||= episode.hardStopAnnounced;
			} else if (
				episode.admittedNoticeCount >= BLOCK_NOTICE_THRESHOLD &&
				(armedEpisode === undefined || kind === "discovery")
			) {
				armedEpisode = episode;
			}
		}
		// Attribute at execution start: the warning call itself must be allowed even if its preflight runs later.
		if (armedEpisode !== undefined) this.blockAttempts.set(toolCallId, armedEpisode);
		return patternChanged;
	}

	observeNotice(detection: LoopGuardDetection): void {
		if (detection.kind !== "identical" && detection.kind !== "discovery") return;
		let episode = this.episodes.get(detection.kind);
		if (episode?.fingerprint !== detection.fingerprint) {
			episode = {
				kind: detection.kind,
				fingerprint: detection.fingerprint,
				toolName: detection.toolName,
				admittedNoticeCount: 0,
				blockedCallCount: 0,
				hardStopAnnounced: false,
			};
			this.episodes.set(detection.kind, episode);
		}
		episode.admittedNoticeCount++;
	}

	finishTurn(): void {
		this.blockAttempts.clear();
	}

	consumeToolCall(toolCallId: string): LoopEscalationDecision {
		const attempt = this.blockAttempts.get(toolCallId);
		this.blockAttempts.delete(toolCallId);
		if (attempt === undefined || attempt !== this.episodes.get(attempt.kind)) {
			return ALLOW_DECISION;
		}
		attempt.blockedCallCount++;
		if (attempt.blockedCallCount >= HARD_STOP_BLOCK_THRESHOLD) {
			const announce = !attempt.hardStopAnnounced;
			attempt.hardStopAnnounced = true;
			return {
				kind: "hardStop",
				toolName: attempt.toolName,
				blockedCallCount: attempt.blockedCallCount,
				announce,
			};
		}
		return {
			kind: "block",
			toolName: attempt.toolName,
			blockedCallCount: attempt.blockedCallCount,
		};
	}

	reset(): void {
		this.episodes.clear();
		this.blockAttempts.clear();
	}
}
