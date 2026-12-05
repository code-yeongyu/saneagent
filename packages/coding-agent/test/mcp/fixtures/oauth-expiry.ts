// A stored sign-in whose access token is about to expire: a one-hour token with 10 s left, inside the refresh
// leeway (a tenth of the lifetime, at most a minute), so the next use refreshes it.
export function nearExpiry(now = Date.now()): { expiresAt: number; obtainedAt: number } {
	return { expiresAt: now + 10_000, obtainedAt: now - 3_590_000 };
}
