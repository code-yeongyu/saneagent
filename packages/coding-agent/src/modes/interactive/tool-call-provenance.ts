/**
 * Whether a built-in tool ran each call, recorded when the call started. The registry can change afterwards
 * (reload, extension removal), so a rebuilt card must not ask it again about an old call.
 */
export class ToolCallProvenance {
	private readonly sessions = new Map<string, Map<string, boolean>>();

	capture(sessionId: string, toolCallId: string, trustedBuiltIn: boolean): boolean {
		let calls = this.sessions.get(sessionId);
		if (!calls) {
			calls = new Map();
			this.sessions.set(sessionId, calls);
		}
		calls.set(toolCallId, trustedBuiltIn);
		return trustedBuiltIn;
	}

	/** `undefined` for a call this process never saw start, such as one from a resumed transcript. */
	get(sessionId: string, toolCallId: string): boolean | undefined {
		return this.sessions.get(sessionId)?.get(toolCallId);
	}
}
