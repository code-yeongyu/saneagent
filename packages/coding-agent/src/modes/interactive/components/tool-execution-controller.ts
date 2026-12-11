import { isAtomicToolPassthrough } from "./atomic-tool-metadata.ts";
import { AtomicToolRow } from "./atomic-tool-row.ts";
import type { ToolExecutionRenderState, ToolOutputMode } from "./tool-execution-types.ts";

/**
 * A card's output mode and, in atomic mode, the one-line row that stands in for its renderer.
 *
 * The row is observed state, not built output: it survives the card releasing its rendered content, so the
 * line and call counts seen while a tool streamed are still there when a released card is painted again.
 */
export class ToolExecutionController {
	readonly #toolName: string;
	#trustedBuiltIn: boolean;
	#mode: ToolOutputMode;
	#row: AtomicToolRow | undefined;

	constructor(toolName: string, trustedBuiltIn: boolean, mode: ToolOutputMode) {
		this.#toolName = toolName;
		this.#trustedBuiltIn = trustedBuiltIn;
		this.#mode = mode;
	}

	get mode(): ToolOutputMode {
		return this.#mode;
	}

	get expanded(): boolean {
		return this.#mode === "expanded";
	}

	/** Whether the row replaces this card's renderer; some built-in tools keep theirs in atomic mode. */
	get atomic(): boolean {
		return this.#mode === "atomic" && !isAtomicToolPassthrough(this.#toolName, this.#trustedBuiltIn);
	}

	get spinning(): boolean {
		return this.#row?.spinning ?? false;
	}

	setMode(mode: ToolOutputMode): void {
		this.#mode = mode;
	}

	/** The row's facts depend on trust, so a change starts a new observation. Returns whether it changed. */
	setTrustedBuiltIn(trustedBuiltIn: boolean): boolean {
		if (this.#trustedBuiltIn === trustedBuiltIn) return false;
		this.#trustedBuiltIn = trustedBuiltIn;
		this.#row = undefined;
		return true;
	}

	observe(state: ToolExecutionRenderState): void {
		if (this.#row) this.#row.update(state);
		else this.#row = new AtomicToolRow({ toolName: this.#toolName, trustedBuiltIn: this.#trustedBuiltIn }, state);
	}

	render(width: number): string[] {
		return this.#row?.render(width) ?? [];
	}
}
