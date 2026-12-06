/**
 * Masks the one credential value senpi forwarded to the agent, in everything the agent sends
 * back. A trailing fragment that could be the start of the value is held back, so a value split
 * across progress chunks is masked as well. Vibe's own login store is never read.
 */
export function credentialMask(credential: string | undefined) {
	const secret = credential?.trim() ?? "";
	const mask = (text: string): string => (secret.length === 0 ? text : text.replaceAll(secret, "[REDACTED]"));
	let held = "";
	return {
		mask,
		push(text: string): string {
			let ready = held + text;
			held = "";
			for (let size = Math.min(secret.length - 1, ready.length); size > 0; size--) {
				if (ready.endsWith(secret.slice(0, size))) {
					held = ready.slice(ready.length - size);
					ready = ready.slice(0, ready.length - size);
					break;
				}
			}
			return mask(ready);
		},
		finish(): string {
			const tail = mask(held);
			held = "";
			return tail;
		},
	};
}
