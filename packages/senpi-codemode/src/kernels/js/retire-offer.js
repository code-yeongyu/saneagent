// How long a retire offer leaves the event loop to the cells' own work. An idle runtime ends within a few ms; one
// that has not ended by then is treated as occupied, which only ever keeps a kernel (senpi#7770).
const RETIRE_OFFER_WINDOW_MS = 200;

/**
 * The kernel side of a retire offer. `offer()` stops the transport holding the event loop open for the host; anything
 * a cell left alive (a server, a timer, a child, a socket) still holds it. With nothing alive the runtime ends the
 * kernel before the unref'd timer fires; otherwise the timer takes the channel back and the kernel declines, its state
 * untouched. `end()` closes an open offer early (a message arrived) and declines it.
 */
export function createRetireOffer({ transport, emit, occupied }) {
	let open = null;

	function end() {
		if (open === null) return;
		clearTimeout(open.back);
		open.restore();
		open = null;
		emit({ type: "retire-declined" });
	}

	function offer() {
		if (open !== null || occupied()) {
			emit({ type: "retire-declined" });
			return;
		}
		const back = setTimeout(end, RETIRE_OFFER_WINDOW_MS);
		back.unref?.();
		open = { restore: transport.release(), back };
	}

	return { offer, end };
}
