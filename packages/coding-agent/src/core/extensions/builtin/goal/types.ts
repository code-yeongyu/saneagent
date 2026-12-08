export const GOAL_STATUS_VALUES = ["active", "paused", "blocked", "complete"] as const;
export const MODEL_SETTABLE_GOAL_STATUS_VALUES = ["complete", "blocked"] as const;

export type GoalStatus = (typeof GOAL_STATUS_VALUES)[number];
export type ModelSettableGoalStatus = (typeof MODEL_SETTABLE_GOAL_STATUS_VALUES)[number];

export type GoalStoreRef = {
	baseDir: string;
	threadId: string;
};

export type GoalAccountingMode = "active" | "activeOrBlocked" | "activeOrComplete";
export type GoalUpdateSource = "model" | "user";

/** Deny reason + counters captured with a stop claim, so a later session start can re-append the stop entries if the process died between the claim and the append (senpi#3015). */
export type GoalContinuationStoppedDetail = {
	reason:
		| "cap"
		| "stale"
		| "repetition"
		| "idle"
		| "awaiting-input"
		| "length-exhausted"
		| "no-progress"
		| "context-overflow";
	consecutiveContinuations: number;
	unattendedContinuations: number;
	noProgressContinuations: number;
};

export type Goal = {
	id: string;
	threadId: string;
	objective: string;
	status: GoalStatus;
	tokenBudget?: number;
	tokensUsed: number;
	timeUsedSeconds: number;
	consecutiveContinuations?: number;
	unattendedContinuations?: number;
	noProgressContinuations?: number;
	lastContinuationSignature?: string;
	/** Durable claim for a stopped continuation; cleared by input, resume, or a delivered continuation. */
	continuationStoppedAt?: number;
	/** Stop-publication payload captured with the claim; cleared together with it. */
	continuationStoppedDetail?: GoalContinuationStoppedDetail;
	createdAt: number;
	updatedAt: number;
	lastStartedAt?: number;
	blockedReason?: string;
	blockedAt?: number;
	completedAt?: number;
};

export type GoalFile = {
	version: 1;
	goal: Goal | null;
};

export type TokenUsageSnapshot = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
};

export type GoalUpdate = {
	objective?: string;
	status?: GoalStatus;
	reason?: string;
	tokenBudget?: number | null;
};

export type GoalToolSnapshot = {
	threadId: string;
	objective: string;
	/** Display status; a stale-stopped active store goal is presented as paused. */
	status: GoalStatus;
	continuationStoppedAt?: number;
	tokensUsed: number;
	timeUsedSeconds: number;
	createdAt: number;
	updatedAt: number;
	blockedReason?: string;
	blockedAt?: number;
};

export type GoalToolResponse = {
	goal: GoalToolSnapshot | null;
	continuation?: {
		status: "stale_stopped";
		message: string;
	};
};

/** Preserve the store's resumable active state while displaying its closed window as paused. */
export function goalDisplayStatus(goal: Pick<Goal, "status" | "continuationStoppedAt">): GoalStatus {
	return goal.status === "active" && goal.continuationStoppedAt !== undefined ? "paused" : goal.status;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}
