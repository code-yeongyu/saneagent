import { describe, expect, it } from "vitest";
import { createEventBus } from "../../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../../src/core/extensions/loader.ts";
import {
	SecretResolverConflictError,
	type SecretResolverRegistration,
	SecretResolvers,
} from "../../src/core/secret-fill/resolvers.ts";
import { FILLED_SECRET_MASK, FilledSecretScrub } from "../../src/core/secret-fill/scrub.ts";

// senpi#7945 public extension contract: which resolver answers a reference, what the caller gets back for every
// failure, and that a value is in the session scrub before the caller holds it.

const ORIGIN = "https://accounts.example.com";

function fixed(prefix: string, answer: unknown, seen: string[] = []): SecretResolverRegistration {
	return {
		prefix,
		resolve: async ({ ref, origin }) => {
			seen.push(`${ref} ${origin}`);
			return answer as never;
		},
	};
}

describe("SecretResolvers (senpi#7945)", () => {
	it("the longest matching prefix answers, and its value is scrubbed before the caller holds it", async () => {
		const resolvers = new SecretResolvers();
		const scrub = new FilledSecretScrub();
		const seen: string[] = [];
		// The specific prefix registers first, so a last-registered-wins match would answer from the generic one.
		resolvers.register(fixed("typevault://mail-otp/", { ok: true, value: "493817" }, seen), "mail");
		resolvers.register(fixed("typevault://", { ok: false, code: "not_allowed" }), "vault");

		const answer = await resolvers.resolve({ ref: "typevault://mail-otp/abc", origin: ORIGIN }, scrub);

		expect(answer).toEqual({ ok: true, value: "493817" });
		expect(seen).toEqual([`typevault://mail-otp/abc ${ORIGIN}`]);
		expect(scrub.text("code 493817")).toBe(`code ${FILLED_SECRET_MASK}`);
		expect(await resolvers.resolve({ ref: "typevault://item/x", origin: ORIGIN }, scrub)).toEqual({
			ok: false,
			code: "not_allowed",
		});
	});

	it("a reference no prefix matches, or the bare prefix itself, is no_resolver", async () => {
		const resolvers = new SecretResolvers();
		resolvers.register(fixed("test://code/", { ok: true, value: "493817" }), "test");
		const scrub = new FilledSecretScrub();
		expect(await resolvers.resolve({ ref: "unknown://x", origin: ORIGIN }, scrub)).toEqual({
			ok: false,
			code: "no_resolver",
		});
		expect(await resolvers.resolve({ ref: "test://code/", origin: ORIGIN }, scrub)).toEqual({
			ok: false,
			code: "no_resolver",
		});
		expect(scrub.active).toBe(false);
	});

	it("a prefix registered twice throws, naming the first owner; a malformed or mixed-case prefix throws", () => {
		const resolvers = new SecretResolvers();
		resolvers.register(fixed("test://code/", { ok: true, value: "x" }), "first");
		const second = () => resolvers.register(fixed("test://code/", { ok: true, value: "x" }), "second");
		expect(second).toThrow(SecretResolverConflictError);
		expect(second).toThrow(/already registered by "first"/);
		for (const prefix of ["", "test", "test:/", "test://code", "test://co de/", "Test://code/"])
			expect(() => resolvers.register(fixed(prefix, { ok: true, value: "x" }), "bad")).toThrow(TypeError);
	});

	it("an origin that is not a serialized URL origin is not_allowed and the resolver is never asked", async () => {
		const resolvers = new SecretResolvers();
		const seen: string[] = [];
		resolvers.register(fixed("test://code/", { ok: true, value: "493817" }, seen), "test");
		for (const origin of [
			"https://accounts.example.com/",
			"https://accounts.example.com/login",
			"about:blank",
			"nope",
		])
			expect(await resolvers.resolve({ ref: "test://code/1", origin }, new FilledSecretScrub())).toEqual({
				ok: false,
				code: "not_allowed",
			});
		expect(seen).toEqual([]);
	});

	it("a throwing, malformed, unknown-code or slow resolver fails closed as unavailable; no scrub resolves nothing", async () => {
		const answers: Array<SecretResolverRegistration["resolve"]> = [
			async () => {
				throw new Error("boom 493817");
			},
			async () => ({ ok: true, value: "" }),
			async () => ({ ok: false, code: "no_grant" }) as never,
			async () => "493817" as never,
			() => new Promise(() => {}),
		];
		for (const resolve of answers) {
			const resolvers = new SecretResolvers(10);
			resolvers.register({ prefix: "test://code/", resolve }, "test");
			expect(await resolvers.resolve({ ref: "test://code/1", origin: ORIGIN }, new FilledSecretScrub())).toEqual({
				ok: false,
				code: "unavailable",
			});
		}
		const resolvers = new SecretResolvers();
		resolvers.register(fixed("test://code/", { ok: true, value: "493817" }), "test");
		expect(await resolvers.resolve({ ref: "test://code/1", origin: ORIGIN }, undefined)).toEqual({
			ok: false,
			code: "unavailable",
		});
	});
});

describe("pi.registerSecretResolver while an extension loads (senpi#7945)", () => {
	it("an extension that fails to load after registering leaves no resolver behind", async () => {
		const runtime = createExtensionRuntime();
		await expect(
			loadExtensionFromFactory(
				(pi) => {
					pi.registerSecretResolver(fixed("test://code/", { ok: true, value: "493817" }));
					throw new Error("factory failed");
				},
				process.cwd(),
				createEventBus(),
				runtime,
			),
		).rejects.toThrow("factory failed");
		const answer = await runtime.secretResolvers.resolve(
			{ ref: "test://code/1", origin: ORIGIN },
			new FilledSecretScrub(),
		);
		expect(answer).toEqual({ ok: false, code: "no_resolver" });
	});

	it("a loading extension that registers one prefix twice throws at once", async () => {
		await expect(
			loadExtensionFromFactory(
				(pi) => {
					pi.registerSecretResolver(fixed("test://code/", { ok: true, value: "x" }));
					pi.registerSecretResolver(fixed("test://code/", { ok: true, value: "x" }));
				},
				process.cwd(),
				createEventBus(),
				createExtensionRuntime(),
			),
		).rejects.toThrow(SecretResolverConflictError);
	});
});
