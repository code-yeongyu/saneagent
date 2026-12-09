/**
 * The working line while the active provider request receives no bytes (senpi#4608): `waiting for provider · 23s
 * silent`, counted up once a second from the `provider_wait` session event until the event clears it.
 */
export class ProviderWaitStatus {
	private readonly render: (text: string | undefined) => void;
	private timer: ReturnType<typeof setInterval> | undefined;

	/** `render(undefined)` asks the caller to restore its own working line. */
	constructor(render: (text: string | undefined) => void) {
		this.render = render;
	}

	update(silentSince: number | undefined): void {
		this.stop();
		if (silentSince === undefined) {
			this.render(undefined);
			return;
		}
		const tick = () => this.render(`waiting for provider · ${Math.floor((Date.now() - silentSince) / 1000)}s silent`);
		tick();
		this.timer = setInterval(tick, 1000);
	}

	dispose(): void {
		this.stop();
	}

	private stop(): void {
		clearInterval(this.timer);
		this.timer = undefined;
	}
}
