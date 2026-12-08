// senpi#8168 fixture: N long-lived, many-times-compacted session transcripts, shaped like an orchestrator's (each
// round is chat turns, delivered `custom_message` entries, per-turn `custom` state entries, then one compaction that
// keeps only the round's last turn). The restore soak (8168-restore-soak.ts) opens them on a fresh host.
import { join } from "node:path";
import { SessionManager } from "../../src/core/session-manager.ts";

export interface FixtureShape {
	readonly sessions: number;
	readonly rounds: number;
	readonly turnsPerRound: number;
	readonly deliveriesPerTurn: number;
	readonly customPerTurn: number;
}

const filler = (label: string, bytes: number): string =>
	`${label} ${"x".repeat(Math.max(0, bytes - label.length - 1))}`;

function assistant(text: string) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "openai-completions" as const,
		provider: "bench3110",
		model: "m1",
		usage: {
			input: 10,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

export function writeFixtureSessions(cwd: string, sessionDir: string, shape: FixtureShape): string[] {
	const paths: string[] = [];
	for (let index = 0; index < shape.sessions; index++) {
		const manager = SessionManager.create(cwd, sessionDir);
		for (let round = 0; round < shape.rounds; round++) {
			let lastUserId = "";
			for (let turn = 0; turn < shape.turnsPerRound; turn++) {
				lastUserId = manager.appendMessage({
					role: "user",
					content: [{ type: "text", text: filler(`s${index} r${round} t${turn}`, 1500) }],
					timestamp: Date.now(),
				});
				for (let delivery = 0; delivery < shape.deliveriesPerTurn; delivery++)
					manager.appendCustomMessageEntry("session_control_delivery", filler(`delivery ${delivery}`, 3600), true);
				for (let custom = 0; custom < shape.customPerTurn; custom++)
					manager.appendCustomEntry("engine-turn-start", { round, turn, custom, note: filler("state", 400) });
				manager.appendMessage(assistant(filler(`answer ${turn}`, 2000)));
			}
			manager.appendCompaction(filler(`summary ${round}`, 4000), lastUserId, 50_000);
		}
		const file = manager.getSessionFile();
		if (file === undefined) throw new Error("fixture session has no file");
		paths.push(file);
		manager.dispose();
	}
	return paths;
}

export const fixtureSessionDir = (agentDir: string): string => join(agentDir, "sessions", "fixtures");
