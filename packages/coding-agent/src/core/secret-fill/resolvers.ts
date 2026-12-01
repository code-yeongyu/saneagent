import type { FilledSecretScrub } from "./scrub.ts";

/**
 * Fill by secret reference (senpi#7945). An extension registers one resolver per reference prefix; the eval
 * kernel's browser library asks the session to resolve a reference for the origin the browser reports, and the
 * value goes to that library only, never to the model. A resolved value joins the session scrub before it is
 * returned, so no later output of the session can carry it.
 */
export const SECRET_RESOLVER_CODES = [
	"not_found",
	"origin_mismatch",
	"unverified_sender",
	"not_allowed",
	"unavailable",
] as const;
export type SecretResolverCode = (typeof SECRET_RESOLVER_CODES)[number];
export type SecretResolutionCode = SecretResolverCode | "no_resolver";

export interface SecretResolverRequest {
	readonly ref: string;
	readonly origin: string;
	readonly signal: AbortSignal;
}
export type SecretResolverAnswer = { ok: true; value: string } | { ok: false; code: SecretResolverCode };
export interface SecretResolverRegistration {
	/** A scheme prefix such as `typevault://mail-otp/`; it ends in `/`. The longest matching prefix wins. */
	readonly prefix: string;
	resolve(request: SecretResolverRequest): Promise<SecretResolverAnswer>;
}
export interface SecretFillRequest {
	readonly ref: string;
	readonly origin: string;
}
export type SecretFillResolution = { ok: true; value: string } | { ok: false; code: SecretResolutionCode };

/** How long a resolver may take before the fill is answered `unavailable`. */
const SECRET_RESOLVE_TIMEOUT_MS = 10_000;

export class SecretResolverConflictError extends Error {
	readonly name = "SecretResolverConflictError";
	constructor(prefix: string, owner: string, extensionPath: string) {
		super(`Secret resolver prefix "${prefix}" from "${extensionPath}" is already registered by "${owner}".`);
	}
}

interface RegisteredResolver {
	readonly registration: SecretResolverRegistration;
	readonly extensionPath: string;
}

function isSerializedOrigin(origin: string): boolean {
	if (!URL.canParse(origin)) return false;
	const serialized = new URL(origin).origin;
	return serialized !== "null" && serialized === origin;
}

function parseAnswer(answer: unknown): SecretResolverAnswer {
	if (typeof answer !== "object" || answer === null) return { ok: false, code: "unavailable" };
	const ok: unknown = Reflect.get(answer, "ok");
	if (ok === true) {
		const value: unknown = Reflect.get(answer, "value");
		return typeof value === "string" && value.length > 0 ? { ok: true, value } : { ok: false, code: "unavailable" };
	}
	const code: unknown = Reflect.get(answer, "code");
	const known = SECRET_RESOLVER_CODES.find((candidate) => candidate === code);
	return ok === false && known !== undefined ? { ok: false, code: known } : { ok: false, code: "unavailable" };
}

export class SecretResolvers {
	readonly #resolvers = new Map<string, RegisteredResolver>();
	readonly #timeoutMs: number;

	constructor(timeoutMs = SECRET_RESOLVE_TIMEOUT_MS) {
		this.#timeoutMs = timeoutMs;
	}

	register(registration: SecretResolverRegistration, extensionPath: string): void {
		this.assertRegistrable(registration, extensionPath);
		this.#resolvers.set(registration.prefix, { registration, extensionPath });
	}

	/** Throws what {@link register} would throw, without registering: a loading extension stages the registration. */
	assertRegistrable(registration: SecretResolverRegistration, extensionPath: string): void {
		const prefix: unknown = registration?.prefix;
		if (typeof prefix !== "string" || !/^[a-z][a-z0-9+.-]*:\/\/(?:[^\s]*\/)?$/.test(prefix)) {
			throw new TypeError(
				`Secret resolver prefix must be a lowercase "<scheme>://" optionally followed by a path ending in "/".`,
			);
		}
		if (typeof registration.resolve !== "function") throw new TypeError("Secret resolver must define resolve().");
		const existing = this.#resolvers.get(prefix);
		if (existing) throw new SecretResolverConflictError(prefix, existing.extensionPath, extensionPath);
	}

	/**
	 * Answers a code for every failure; a resolver's own error never surfaces, since it may quote the value. A value is
	 * added to `scrub` (the session's) before it is returned; without a session scrub nothing is resolved.
	 */
	async resolve(
		request: SecretFillRequest,
		scrub: FilledSecretScrub | undefined,
		signal?: AbortSignal,
	): Promise<SecretFillResolution> {
		const resolver = this.#match(request.ref);
		if (!resolver) return { ok: false, code: "no_resolver" };
		if (!isSerializedOrigin(request.origin)) return { ok: false, code: "not_allowed" };
		if (!scrub) return { ok: false, code: "unavailable" };
		const bound = AbortSignal.timeout(this.#timeoutMs);
		const combined = signal ? AbortSignal.any([signal, bound]) : bound;
		let answer: SecretResolverAnswer;
		try {
			answer = parseAnswer(
				await Promise.race([
					resolver.registration.resolve({ ref: request.ref, origin: request.origin, signal: combined }),
					new Promise<never>((_resolve, reject) => {
						if (combined.aborted) reject(combined.reason);
						combined.addEventListener("abort", () => reject(combined.reason), { once: true });
					}),
				]),
			);
		} catch {
			return { ok: false, code: "unavailable" };
		}
		if (answer.ok) scrub.add(answer.value);
		return answer;
	}

	#match(ref: string): RegisteredResolver | undefined {
		let best: RegisteredResolver | undefined;
		for (const [prefix, resolver] of this.#resolvers) {
			if (
				ref.startsWith(prefix) &&
				ref.length > prefix.length &&
				(!best || prefix.length > best.registration.prefix.length)
			)
				best = resolver;
		}
		return best;
	}
}
