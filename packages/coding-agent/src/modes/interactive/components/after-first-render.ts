import type { Component } from "@earendil-works/pi-tui";

/**
 * Renders nothing and runs `effect` once, after the first frame that composed it. The TUI writes a frame in the same
 * synchronous pass that renders its components, so the microtask runs once that frame is out (senpi#3499).
 */
export function afterFirstRender(effect: () => void): Component {
	let pending = true;
	return {
		render: () => {
			if (pending) {
				pending = false;
				queueMicrotask(effect);
			}
			return [];
		},
		invalidate: () => {},
	};
}
