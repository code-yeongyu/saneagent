import { Container, Spacer, type TUI } from "@earendil-works/pi-tui";
import { isModelOnlyText } from "../../../core/tools/model-only-text.ts";
import { GrokToolRow } from "../grok/tool-row.ts";
import { createBoundedRenderSignature } from "./render-signature.ts";
import { ToolExecutionAnimation, toolCardSpins, toolCardStrikes } from "./tool-execution-animation.ts";
import { serializedToolResultBytes, ToolExecutionRenderCache } from "./tool-execution-cache.ts";
import { ToolExecutionController } from "./tool-execution-controller.ts";
import { collapseFallbackResult } from "./tool-execution-fallback-preview.ts";
import { ToolExecutionImages } from "./tool-execution-images.ts";
import { ToolExecutionRenderer } from "./tool-execution-renderer.ts";
import type {
	ToolExecutionIdentity,
	ToolExecutionRenderState,
	ToolExecutionResult,
	ToolOutputMode,
	ToolRenderers,
} from "./tool-execution-types.ts";

export type { ToolRenderers } from "./tool-execution-types.ts";

export interface ToolExecutionOptions {
	showImages?: boolean;
	imageWidthCells?: number;
	outputMode?: ToolOutputMode;
	/** A built-in tool ran this call. Atomic rows read result facts, and keep dedicated renderers, only then. */
	trustedBuiltIn?: boolean;
}

/** Visual shell chosen by interactive chrome; classic remains the default. */
export type ToolExecutionPresentation = "classic" | "grok";

export class ToolExecutionComponent extends Container {
	private readonly identity: ToolExecutionIdentity;
	private readonly ui: TUI;
	private readonly renderer: ToolExecutionRenderer | undefined;
	private readonly images: ToolExecutionImages | undefined;
	private readonly grokRow: GrokToolRow | undefined;
	private readonly presentation: ToolExecutionPresentation;
	private readonly controller: ToolExecutionController;
	private args: unknown;
	private showImages: boolean;
	private imageWidthCells: number;
	private isPartial = true;
	private executionStarted = false;
	private argsComplete = false;
	/** `stopAnimation` ran, so a later mode change must not start the spinner of an abandoned call again. */
	private animationStopped = false;
	private result?: ToolExecutionResult;
	private lastDisplaySignature?: string;
	/** Built content was dropped by `invalidate`; the next render rebuilds it. */
	private displayReleased = false;
	private readonly renderCache = new ToolExecutionRenderCache();
	private readonly animation = new ToolExecutionAnimation({
		invalidate: () => this.invalidateRenderCache(),
		redraw: () => {
			this.updateDisplay();
			this.ui.requestRender();
		},
	});

	constructor(
		toolName: string,
		toolCallId: string,
		args: unknown,
		options: ToolExecutionOptions = {},
		toolDefinition: ToolRenderers | undefined,
		ui: TUI,
		cwd: string,
		presentation: ToolExecutionPresentation = "classic",
	) {
		super();
		this.identity = { toolName, toolCallId, cwd, toolDefinition };
		this.args = args;
		this.controller = new ToolExecutionController(
			toolName,
			options.trustedBuiltIn ?? false,
			options.outputMode ?? "collapsed",
		);
		this.showImages = options.showImages ?? true;
		this.imageWidthCells = options.imageWidthCells ?? 60;
		this.ui = ui;
		this.presentation = presentation;
		const initialState = this.createRenderState();
		if (this.presentation === "grok") {
			this.grokRow = new GrokToolRow({
				toolName: this.identity.toolName,
				isPartial: initialState.isPartial,
				result: initialState.result,
			});
			this.addChild(new Spacer(1));
			this.addChild(this.grokRow);
		} else {
			this.renderer = new ToolExecutionRenderer(
				this.identity,
				initialState,
				// A renderer asking for a rerender (`context.invalidate()`, e.g. after an async load it cached on its
				// own component) rebuilds now and keeps that component as `lastComponent`; only invalidation from
				// the TUI tree releases the content.
				() => {
					// An atomic row hides the renderer, so its request has nothing to repaint.
					if (this.controller.atomic) return;
					this.rebuildNow();
					this.ui.requestRender();
				},
				// Left-clicking a finished tool card toggles it like the expand keybinding does.
				() => {
					this.setExpanded(!this.controller.expanded);
					this.ui.requestRender();
				},
			);
			this.images = new ToolExecutionImages(() => {
				this.invalidateRenderCache();
				this.ui.requestRender();
			});
			this.addChild(new Spacer(1));
			this.addChild(this.renderer);
			this.addChild(this.images);
		}
		this.updateSpinnerAnimation();
		this.updateDisplay();
	}

	updateArgs(args: unknown): void {
		this.args = args;
		this.lastDisplaySignature = undefined;
		this.updateSpinnerAnimation();
		this.updateDisplay();
	}

	/** Read-only presentation state; execution routing continues to own this original card. */
	get presentationSnapshot() {
		return {
			identity: this.identity,
			state: this.createRenderState(),
			presentation: this.presentation,
			atomic: this.controller.atomic,
		};
	}

	markExecutionStarted(): void {
		this.executionStarted = true;
		this.updateSpinnerAnimation();
		this.updateDisplay();
		this.ui.requestRender();
	}

	setArgsComplete(): void {
		this.argsComplete = true;
		this.updateSpinnerAnimation();
		this.updateDisplay();
		this.ui.requestRender();
	}

	updateResult(result: ToolExecutionResult, isPartial = false): void {
		this.result = result;
		this.isPartial = isPartial;
		// senpi#1960: a finished card's retained result is measured once at finalize; a streaming card keeps its last figure.
		if (!isPartial) {
			this.argsComplete = true;
			this.renderCache.finalizeResult(serializedToolResultBytes(result));
		}
		this.lastDisplaySignature = undefined;
		this.updateSpinnerAnimation();
		this.updateTodoStrikeAnimation();
		this.updateDisplay();
		if (!this.controller.atomic) this.images?.updateResult(result);
		this.renderCache.setImages(result.content.filter((part) => part.type === "image").length);
		this.invalidateRenderCache();
	}

	stopAnimation(): void {
		this.animationStopped = true;
		this.animation.stop();
	}

	override dispose(): void {
		this.stopAnimation();
		this.renderCache.dispose();
		super.dispose();
	}

	/** Leaves an atomic card alone when asked for "not expanded", which it already is. */
	setExpanded(expanded: boolean): void {
		if (expanded !== this.controller.expanded) this.setOutputMode(expanded ? "expanded" : "collapsed");
	}

	setOutputMode(outputMode: ToolOutputMode): void {
		if (outputMode === this.controller.mode) return;
		const wasAtomic = this.controller.atomic;
		this.controller.setMode(outputMode);
		this.applyPresentationChange(wasAtomic);
	}

	/** Provenance is known once execution starts, after a streaming card was already built. */
	setTrustedBuiltIn(trustedBuiltIn: boolean): void {
		const wasAtomic = this.controller.atomic;
		if (this.controller.setTrustedBuiltIn(trustedBuiltIn)) this.applyPresentationChange(wasAtomic);
	}

	/** Releases the renderer under an atomic row, or restores what the row replaced. */
	private applyPresentationChange(wasAtomic: boolean): void {
		if (this.controller.atomic) {
			if (!wasAtomic) this.renderer?.suspend();
			this.animation.strike(false);
		} else if (wasAtomic && this.result) {
			this.images?.updateResult(this.result);
		}
		this.lastDisplaySignature = undefined;
		if (!this.animationStopped) this.updateSpinnerAnimation();
		this.updateDisplay();
	}

	setShowImages(show: boolean): void {
		this.showImages = show;
		this.updateDisplay();
	}

	setImageWidthCells(width: number): void {
		this.imageWidthCells = Math.max(1, Math.floor(width));
		this.updateDisplay();
	}

	/**
	 * Drops the built call and result content (and its styled output) instead of rebuilding it here;
	 * `render` rebuilds it from the card's state the next time the card is painted (#2537). Every card
	 * in the transcript is invalidated together (theme or terminal-capability changes, and the cards
	 * that scroll above the kept main-screen history), so an eager rebuild kept every finished card's
	 * output for the rest of the session. Grok rows and animating cards are rebuilt at once, as before.
	 */
	private rebuildNow(): void {
		this.invalidateRenderCache();
		super.invalidate();
		this.lastDisplaySignature = undefined;
		this.updateDisplay();
	}

	override invalidate(): void {
		this.invalidateRenderCache();
		super.invalidate();
		this.lastDisplaySignature = undefined;
		const renderer = this.renderer;
		if (renderer !== undefined && !this.animation.running) {
			renderer.releaseContent();
			this.displayReleased = true;
			return;
		}
		this.updateDisplay();
	}

	/**
	 * A finished card renders from state that only changes through this class's setters, each of which
	 * moves the revision. Cards still streaming arguments, running, animating, or in the grok
	 * presentation keep rendering every frame because their output can change between setter calls.
	 */
	override getRenderRevision(): number | undefined {
		if (
			this.presentation === "grok" ||
			this.isPartial ||
			!this.argsComplete ||
			this.result === undefined ||
			this.animation.running
		) {
			return undefined;
		}
		return this.renderCache.revision;
	}

	override render(width: number): string[] {
		const atomic = this.controller.atomic;
		if (this.presentation === "grok" && !atomic) return super.render(width);

		if (this.displayReleased) {
			this.displayReleased = false;
			this.updateDisplay();
		}
		// Every change to an atomic row invalidates the cache, so it needs no signature of the card state.
		const signature = atomic ? "atomic" : this.createRenderSignature();
		const cached = this.renderCache.read(width, signature);
		if (cached) return cached;

		let lines: string[];
		if (atomic) {
			lines = this.controller.render(width);
		} else {
			const renderer = this.renderer!;
			const images = this.images!;
			if (renderer.hasRendererDefinition && renderer.renderShell === "self") {
				const contentLines = renderer.render(width);
				const imageLines = images.render(width);
				if (contentLines.length === 0 && imageLines.length === 0) return [];
				lines = contentLines.length > 0 ? ["", ...contentLines, ...imageLines] : imageLines;
			} else {
				lines = super.render(width);
			}
		}

		this.renderCache.store(width, signature, lines);
		return lines;
	}

	private updateDisplay(): void {
		// The row replaces every built view. It observes even while the card is released, so a released card
		// misses nothing and repaints the same row.
		if (this.controller.atomic) {
			this.controller.observe(this.createRenderState());
			this.invalidateRenderCache();
			return;
		}
		// A released card (expand-all, show-images, a new image width) only records the change; `render`
		// rebuilds it if the card is painted again, so cards far above the kept history stay released.
		if (this.displayReleased) {
			this.invalidateRenderCache();
			return;
		}
		const displaySignature = this.createRenderSignature();
		if (this.lastDisplaySignature === displaySignature) return;
		this.lastDisplaySignature = displaySignature;
		this.invalidateRenderCache();
		const state = this.createRenderState();
		if (this.grokRow) {
			this.grokRow.update({
				toolName: this.identity.toolName,
				isPartial: state.isPartial,
				result: state.result,
			});
			return;
		}
		const renderer = this.renderer!;
		const renderState =
			renderer.hasRendererDefinition && !renderer.hasResultRenderer
				? { ...state, result: collapseFallbackResult(state.result, state.showImages, state.expanded) }
				: state;
		renderer.update(renderState);
		this.images!.updateOptions({
			showImages: state.showImages,
			maxWidthCells: this.imageWidthCells,
			showRendererFallback: renderer.hasResultRenderer,
		});
	}

	private createRenderState(): ToolExecutionRenderState {
		return {
			args: this.args,
			executionStarted: this.executionStarted,
			argsComplete: this.argsComplete,
			isPartial: this.isPartial,
			expanded: this.controller.expanded,
			showImages: this.showImages,
			spinnerFrame: this.animation.frame,
			result: this.result
				? { ...this.result, content: this.result.content.filter((part) => !isModelOnlyText(part)) }
				: undefined,
		};
	}

	private createRenderSignature(): string {
		return createBoundedRenderSignature({
			...this.createRenderState(),
			imageWidthCells: this.imageWidthCells,
			toolCallId: this.identity.toolCallId,
			toolName: this.identity.toolName,
		});
	}

	private updateSpinnerAnimation(): void {
		if (this.controller.atomic) {
			this.controller.observe(this.createRenderState());
			this.animation.spin(this.controller.spinning);
			return;
		}
		this.animation.spin(toolCardSpins(this.identity.toolName, this.createRenderState()));
	}

	private updateTodoStrikeAnimation(): void {
		const strikes = !this.controller.atomic && toolCardStrikes(this.identity.toolName, this.createRenderState());
		this.animation.strike(strikes);
	}

	private invalidateRenderCache(): void {
		this.renderCache.invalidate();
	}
}
