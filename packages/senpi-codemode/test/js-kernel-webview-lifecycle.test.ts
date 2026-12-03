import type { MessagePort } from "node:worker_threads";
import { Worker } from "node:worker_threads";
import { connectWebViewService } from "@code-yeongyu/senpi";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createWebViewBroker } from "../../coding-agent/src/core/webview/webview-broker.ts";
import { mainThreadWebViewService } from "../../coding-agent/src/core/webview/webview-service.ts";
import { JavaScriptKernel, type JavaScriptKernelOptions } from "../src/kernels/js/context-manager.ts";
import { parseJavaScriptResult, runJavaScriptCell } from "./eval/js-kernel-harness.ts";
import {
	bunChromeChildren,
	bunWebViewAvailable,
	runningPids,
	serveFixturePage,
	type WebViewFixturePage,
} from "./eval/webview-fixtures.ts";

const CELL_TIMEOUT_MS = 60_000;
// Cells run under their own timeouts (up to CELL_TIMEOUT_MS), which retire a stuck worker and its
// Chrome; vitest must not abandon a test before that, or its kernel runs on into the next test.
const BUDGET = { timeout: CELL_TIMEOUT_MS + 30_000 };

let page: WebViewFixturePage | undefined;
const kernels: JavaScriptKernel[] = [];

function url(): string {
	if (!page) throw new Error("fixture page is not running");
	return page.url;
}

function openKernel(options: Partial<JavaScriptKernelOptions> = {}): JavaScriptKernel {
	const kernel = new JavaScriptKernel({
		sessionId: `webview-${crypto.randomUUID()}`,
		cwd: process.cwd(),
		parallelPoolWidth: 1,
		...options,
	});
	kernels.push(kernel);
	return kernel;
}

async function cell(kernel: JavaScriptKernel, code: string, timeoutMs = CELL_TIMEOUT_MS): Promise<unknown> {
	return parseJavaScriptResult((await runJavaScriptCell(kernel, code, timeoutMs)).result);
}

const openView = [
	`globalThis.view = new Bun.WebView({ backend: "chrome", width: 320, height: 240 });`,
	`await view.navigate(URL_PLACEHOLDER);`,
	`return await view.evaluate("document.getElementById('greeting').textContent");`,
].join("\n");

function openViewCell(): string {
	return openView.replace("URL_PLACEHOLDER", JSON.stringify(url()));
}

/** A cell that never settles on its own; `printed` resolves once its output contains `marker`. */
function startCell(kernel: JavaScriptKernel, code: string, marker: string) {
	const cellId = `webview-cell-${crypto.randomUUID()}`;
	const printed = Promise.withResolvers<void>();
	const result = kernel.run({
		cellId,
		code,
		timeoutMs: CELL_TIMEOUT_MS,
		onMessage: (message) => {
			if (message.type === "text" && message.data.includes(marker)) printed.resolve();
		},
	});
	return { cellId, printed: printed.promise, result };
}

function openViewAndHangCell(): string {
	return [
		`globalThis.view = new Bun.WebView({ backend: "chrome", width: 320, height: 240 });`,
		`await view.navigate(${JSON.stringify(url())});`,
		`console.log("view-open");`,
		`await new Promise(() => {});`,
	].join("\n");
}

/**
 * The Chrome this test launched (`pids`, read while it ran) has exited, wherever it was reparented: a Chrome left
 * running would make the next test's launch share the host with it, so a leak fails the test that made it.
 */
async function expectOwnChromeGone(pids: readonly number[]): Promise<void> {
	expect(pids.length).toBeGreaterThan(0);
	await vi.waitFor(async () => expect(await runningPids(pids)).toEqual([]), { timeout: 30_000, interval: 100 });
}

async function expectNoBunChrome(): Promise<void> {
	await vi.waitFor(async () => expect(await bunChromeChildren()).toEqual([]), { timeout: 30_000, interval: 100 });
	expect(mainThreadWebViewService()?.viewCount ?? 0).toBe(0);
}

type Reply = {
	readonly kind: "reply";
	readonly id: number;
	readonly ok: boolean;
	readonly error?: { readonly message: string };
};

function request(
	port: MessagePort,
	message: Readonly<Record<string, unknown>> & { readonly id: number },
): Promise<Reply> {
	return new Promise((resolve) => {
		const onMessage = (reply: Reply): void => {
			if (reply.kind !== "reply" || reply.id !== message.id) return;
			port.off("message", onMessage);
			resolve(reply);
		};
		port.on("message", onMessage);
		port.postMessage(message);
	});
}

describe.skipIf(!bunWebViewAvailable)("Bun.WebView lifecycle across eval kernels", BUDGET, () => {
	beforeAll(async () => {
		page = await serveFixturePage();
	});

	afterEach(async () => {
		await Promise.allSettled(kernels.splice(0).map((kernel) => kernel.close()));
		await expectNoBunChrome();
	}, 60_000);

	afterAll(async () => {
		await page?.stop();
	});

	it("keeps one kernel's views out of another kernel's reach", async () => {
		const owner = openKernel();
		const other = openKernel();
		expect(await cell(owner, openViewCell())).toBe("hello from the fixture");
		expect(await cell(other, openViewCell())).toBe("hello from the fixture");
		await cell(other, "Bun.WebView.closeAll(); return true;");
		await other.reset();
		expect(await cell(owner, `return await view.evaluate("document.title")`)).toBe("kernel-webview");
	});

	it("answers a raw port that names another client's view as unknown, and leaves that view alive", async () => {
		const owner = await connectWebViewService();
		const intruder = await connectWebViewService();
		try {
			const viewId = "owner-view";
			const created = await request(owner.port, {
				kind: "create",
				id: 1,
				viewId,
				options: { backend: "chrome" },
				captureConsole: false,
			});
			expect(created.ok).toBe(true);
			const drive = await request(intruder.port, { kind: "call", id: 1, viewId, method: "navigate", args: [url()] });
			expect(drive).toMatchObject({ ok: false, error: { message: expect.stringContaining("Unknown WebView") } });
			intruder.port.postMessage({ kind: "close", viewId });
			await intruder.release();
			const still = await request(owner.port, { kind: "call", id: 2, viewId, method: "navigate", args: [url()] });
			expect(still.ok).toBe(true);
		} finally {
			await owner.release();
			await intruder.release();
			owner.port.close();
			intruder.port.close();
		}
	});

	it("closes a view the cell left open when its kernel resets, then serves a fresh one", async () => {
		const kernel = openKernel();
		expect(await cell(kernel, openViewCell())).toBe("hello from the fixture");
		expect((await bunChromeChildren()).length).toBeGreaterThan(0);
		await kernel.reset();
		await expectNoBunChrome();
		expect(await cell(kernel, openViewCell())).toBe("hello from the fixture");
	});

	it("closes a view the cell left open when its session closes the kernel", async () => {
		const kernel = openKernel();
		expect(await cell(kernel, openViewCell())).toBe("hello from the fixture");
		await kernel.close();
		await expectNoBunChrome();
	});

	it("closes the view of a cell that hangs past its timeout", async () => {
		const kernel = openKernel();
		const run = await runJavaScriptCell(
			kernel,
			`${openViewCell().replace(/return .*$/u, "")}\nawait new Promise(() => {});`,
			8_000,
		);
		expect(run.result.ok).toBe(false);
		// The timeout keeps the worker (#2788) and stops only the cell: its view closes, and with no other view open its
		// Chrome exits while the kernel stays open (senpi#7984).
		await expectNoBunChrome();
		await expect(
			cell(kernel, `return await view.evaluate("1").then(() => "open", (error) => String(error.message))`),
		).resolves.toMatch(/view is closed/u);
	});

	// senpi#7984: a person's Stop reaches a running cell as an interrupt; the views it opened and their Chrome end with it.
	it("closes a running cell's view and ends its Chrome when the cell is stopped, keeping the kernel", async () => {
		const kernel = openKernel();
		const running = startCell(kernel, openViewAndHangCell(), "view-open");
		await running.printed;
		expect(mainThreadWebViewService()?.viewCount).toBe(1);
		const chrome = await bunChromeChildren();

		const handle = await kernel.interrupt("user-stop", running.cellId);

		expect(await handle.stateRetained).toBe(true);
		expect((await running.result).ok).toBe(false);
		await expectNoBunChrome();
		expect(await cell(kernel, "return 1 + 1")).toBe(2);
		await expectOwnChromeGone(chrome);
	});

	it("closes a view whose launch was in flight when its cell was stopped", async () => {
		const kernel = openKernel();
		const running = startCell(
			kernel,
			`globalThis.view = new Bun.WebView({ backend: "chrome" });\nconsole.log("launching");\nawait view.navigate(${JSON.stringify(url())});\nawait new Promise(() => {});`,
			"launching",
		);
		await running.printed;
		const chrome = await vi.waitFor(
			async () => {
				const pids = await bunChromeChildren();
				expect(pids.length).toBeGreaterThan(0);
				return pids;
			},
			{ timeout: 30_000, interval: 25 },
		);

		await kernel.interrupt("user-stop", running.cellId);

		await expectNoBunChrome();
		await expectOwnChromeGone(chrome);
	});

	it("keeps a finished cell's view open when a later cell of the kernel is stopped", async () => {
		const kernel = openKernel();
		expect(await cell(kernel, openViewCell())).toBe("hello from the fixture");
		const later = startCell(kernel, `console.log("waiting");\nawait new Promise(() => {});`, "waiting");
		await later.printed;

		await kernel.interrupt("user-stop", later.cellId);

		expect((await later.result).ok).toBe(false);
		expect(await cell(kernel, `return await view.evaluate("document.title")`)).toBe("kernel-webview");
		const chrome = await bunChromeChildren();
		expect(chrome.length).toBeGreaterThan(0);

		// The view outlives the stop by design; it ends with its kernel, inside this test.
		await kernel.close();
		await expectOwnChromeGone(chrome);
	});

	it("ends a process-isolated kernel's stopped cell's Chrome, which runs under the kernel child", async () => {
		const kernel = openKernel({ isolation: "process", processExecPath: process.execPath });
		const running = startCell(kernel, openViewAndHangCell(), "view-open");
		await running.printed;
		const child = kernel.processPid;
		if (child === undefined) throw new Error("the process-isolated kernel reports no child pid");
		const chrome = await bunChromeChildren(child);

		await kernel.interrupt("user-stop", running.cellId);

		// Ended while the kernel child still runs: `afterEach` counts only this process's children, not the child's.
		await expectOwnChromeGone(chrome);
	});

	it("releases a killed session worker's views and leaves no Chrome", async () => {
		const broker = createWebViewBroker();
		if (!broker) throw new Error("expected a main-thread WebView service");
		const worker = new Worker(new URL("./eval/webview-session-worker-fixture.ts", import.meta.url), {
			workerData: { webviewBroker: broker.port, url: url() },
			transferList: [broker.port],
		});
		const result: unknown = await new Promise((resolve, reject) => {
			worker.once("message", resolve);
			worker.once("error", reject);
		});
		expect(result).toMatchObject({ ok: true, valueRepr: JSON.stringify("hello from the fixture") });
		expect(mainThreadWebViewService()?.viewCount).toBe(1);
		await worker.terminate();
		await expectNoBunChrome();
		await broker.dispose();
	});
});
