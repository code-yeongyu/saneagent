import type { ModelsRefreshOptions, ModelsRefreshResult } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import {
	describeModelRefreshErrors,
	refreshModelCatalogs,
	refreshModelCatalogsOnRequest,
} from "../src/modes/interactive/model-catalog-refresh.ts";

interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
}

function createDeferred<T>(): Deferred<T> {
	let resolvePromise!: (value: T) => void;
	const promise = new Promise<T>((resolve) => {
		resolvePromise = resolve;
	});
	return { promise, resolve: resolvePromise };
}

function successfulRefresh(): ModelsRefreshResult {
	return { aborted: false, errors: new Map() };
}

describe("interactive model catalog refresh", () => {
	it("shares one runtime refresh between concurrent callers", async () => {
		const deferred = createDeferred<ModelsRefreshResult>();
		const runtime = { refresh: vi.fn((_options?: ModelsRefreshOptions) => deferred.promise) };
		const firstController = new AbortController();
		const secondController = new AbortController();

		const first = refreshModelCatalogs(runtime, firstController.signal);
		const second = refreshModelCatalogs(runtime, secondController.signal);

		expect(runtime.refresh).toHaveBeenCalledOnce();
		deferred.resolve(successfulRefresh());
		await expect(first).resolves.toEqual(successfulRefresh());
		await expect(second).resolves.toEqual(successfulRefresh());
	});

	it("keeps the shared refresh alive when one caller stops waiting", async () => {
		const deferred = createDeferred<ModelsRefreshResult>();
		let refreshSignal: AbortSignal | undefined;
		const runtime = {
			refresh: vi.fn((options?: ModelsRefreshOptions) => {
				refreshSignal = options?.signal;
				return deferred.promise;
			}),
		};
		const firstController = new AbortController();
		const secondController = new AbortController();
		const first = refreshModelCatalogs(runtime, firstController.signal);
		const second = refreshModelCatalogs(runtime, secondController.signal);

		firstController.abort();
		await expect(first).rejects.toMatchObject({ name: "AbortError" });
		expect(refreshSignal?.aborted).toBe(false);

		deferred.resolve(successfulRefresh());
		await expect(second).resolves.toEqual(successfulRefresh());
	});

	it("aborts an abandoned refresh and allows a later refresh to start", async () => {
		const refreshSignals: AbortSignal[] = [];
		const runtime = {
			refresh: vi.fn((options?: ModelsRefreshOptions) => {
				if (options?.signal) refreshSignals.push(options.signal);
				return new Promise<ModelsRefreshResult>(() => {});
			}),
		};
		const firstController = new AbortController();
		const first = refreshModelCatalogs(runtime, firstController.signal);

		firstController.abort();
		await expect(first).rejects.toMatchObject({ name: "AbortError" });
		await vi.waitFor(() => expect(refreshSignals[0]?.aborted).toBe(true));

		const secondController = new AbortController();
		const second = refreshModelCatalogs(runtime, secondController.signal);
		expect(runtime.refresh).toHaveBeenCalledTimes(2);
		secondController.abort();
		await expect(second).rejects.toMatchObject({ name: "AbortError" });
	});

	// senpi#839: a credentialed provider with an empty stored catalog (Ollama with only an env key)
	// listed no model because every interactive refresh ran offline.
	it("fetches catalogs over the network when the user asks for a refresh", async () => {
		const runtime = { refresh: vi.fn((_options?: ModelsRefreshOptions) => Promise.resolve(successfulRefresh())) };

		await refreshModelCatalogsOnRequest(runtime, new AbortController().signal, {});

		expect(runtime.refresh).toHaveBeenCalledOnce();
		expect(runtime.refresh.mock.calls[0]?.[0]?.allowNetwork).toBe(true);
	});

	it("keeps a user-requested refresh offline when OFFLINE is set", async () => {
		const runtime = { refresh: vi.fn((_options?: ModelsRefreshOptions) => Promise.resolve(successfulRefresh())) };

		await refreshModelCatalogsOnRequest(runtime, new AbortController().signal, { PI_OFFLINE: "1" });

		expect(runtime.refresh.mock.calls[0]?.[0]?.allowNetwork).toBeUndefined();
	});

	it("leaves the background refresh under the runtime's own network policy", async () => {
		const runtime = { refresh: vi.fn((_options?: ModelsRefreshOptions) => Promise.resolve(successfulRefresh())) };

		await refreshModelCatalogs(runtime, new AbortController().signal);

		expect(runtime.refresh.mock.calls[0]?.[0]?.allowNetwork).toBeUndefined();
	});

	it("names each failed provider together with its last fetch error", () => {
		const one = describeModelRefreshErrors(new Map([["ollama", new Error("401 Unauthorized")]]));
		const two = describeModelRefreshErrors(
			new Map([
				["openai", new Error("timeout")],
				["ollama", new Error("401 Unauthorized")],
			]),
		);

		expect(describeModelRefreshErrors(new Map())).toBeUndefined();
		expect(one).toContain("ollama: 401 Unauthorized");
		expect(two).toContain("openai: timeout");
		expect(two).toContain("ollama: 401 Unauthorized");
	});

	it("names the command that reopens the picker in the retry hint", () => {
		const errors = new Map([["ollama", new Error("401 Unauthorized")]]);
		expect(describeModelRefreshErrors(errors)).toMatch(/reopen \/model to retry\.$/);
		expect(describeModelRefreshErrors(errors, "/scoped-models")).toMatch(/reopen \/scoped-models to retry\.$/);
	});

	it("does not join an explicit refresh onto an in-flight offline startup refresh", async () => {
		const startup = createDeferred<ModelsRefreshResult>();
		const explicit = createDeferred<ModelsRefreshResult>();
		const runtime = {
			refresh: vi.fn((options?: ModelsRefreshOptions) =>
				options?.allowNetwork ? explicit.promise : startup.promise,
			),
		};

		const offline = refreshModelCatalogs(runtime, new AbortController().signal);
		const requested = refreshModelCatalogsOnRequest(runtime, new AbortController().signal, {});

		expect(runtime.refresh).toHaveBeenCalledTimes(2);
		expect(runtime.refresh.mock.calls[0]?.[0]?.allowNetwork).toBeUndefined();
		expect(runtime.refresh.mock.calls[1]?.[0]).toMatchObject({ allowNetwork: true });
		explicit.resolve(successfulRefresh());
		startup.resolve(successfulRefresh());
		await expect(requested).resolves.toEqual(successfulRefresh());
		await expect(offline).resolves.toEqual(successfulRefresh());
	});
});
