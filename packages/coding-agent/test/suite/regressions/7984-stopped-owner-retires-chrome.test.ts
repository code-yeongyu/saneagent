// senpi#7984: a view closed because the cell that created it was stopped ends Bun's Chrome once no other view or
// launch needs it; an explicit close keeps Chrome warm for the next view, and another kernel's open view keeps it up.
import type { MessagePort } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import type { NativeWebView, NativeWebViewClass } from "../../../src/core/webview/native-webview.ts";
import { WebViewService } from "../../../src/core/webview/webview-service.ts";

class FakeView extends EventTarget implements NativeWebView {
	url = "about:blank";
	title = "";
	loading = false;
	onNavigated: ((url: string, title: string) => void) | null = null;
	onNavigationFailed: ((error: Error) => void) | null = null;
	navigate(): Promise<void> {
		return Promise.resolve();
	}
	close(): void {}
}

const FakeViewClass: NativeWebViewClass = Object.assign(
	class extends FakeView {
		constructor(_options: Readonly<Record<string, unknown>>) {
			super();
		}
	},
	{ closeAll: () => {} },
);

type Reply = { readonly kind: "reply"; readonly id: number; readonly ok: boolean };

let nextId = 1;
function request(port: MessagePort, message: Record<string, unknown>): Promise<Reply> {
	const id = nextId++;
	return new Promise((resolve) => {
		const onMessage = (reply: Reply): void => {
			if (reply.kind !== "reply" || reply.id !== id) return;
			port.off("message", onMessage);
			resolve(reply);
		};
		port.on("message", onMessage);
		port.postMessage({ ...message, id });
	});
}

function createView(port: MessagePort, viewId: string): Promise<Reply> {
	return request(port, { kind: "create", viewId, options: { backend: "chrome" }, captureConsole: false });
}

/** Posts the close, then answers once the service handled it: the port delivers in order. */
async function close(port: MessagePort, viewId: string, ownerStopped: boolean): Promise<void> {
	port.postMessage(ownerStopped ? { kind: "close", viewId, ownerStopped: true } : { kind: "close", viewId });
	const after = await request(port, { kind: "call", viewId, method: "navigate", args: ["about:blank"] });
	expect(after.ok).toBe(false);
}

function serviceCountingRetirements(): { service: WebViewService; retirements: () => number } {
	let retirements = 0;
	const service = new WebViewService(FakeViewClass, {
		attachDeadline: () => ({ reached: new Promise(() => {}), cancel: () => {} }),
		retireChrome: async () => {
			retirements += 1;
		},
	});
	return { service, retirements: () => retirements };
}

describe("a stopped owner's views and Bun's Chrome", () => {
	it("keeps Chrome warm after an explicit close, and ends it once a stopped owner's close leaves it idle", async () => {
		const { service, retirements } = serviceCountingRetirements();
		const { port } = service.connect({});
		expect(await createView(port, "explicit")).toMatchObject({ ok: true });
		await close(port, "explicit", false);
		expect(retirements()).toBe(0);

		expect(await createView(port, "stopped")).toMatchObject({ ok: true });
		await close(port, "stopped", true);

		expect(service.viewCount).toBe(0);
		expect(retirements()).toBe(1);
		port.close();
	});

	it("leaves Chrome up while another kernel's view is open, and ends it after that one's owner stops too", async () => {
		const { service, retirements } = serviceCountingRetirements();
		const stopped = service.connect({});
		const other = service.connect({});
		expect(await createView(stopped.port, "a")).toMatchObject({ ok: true });
		expect(await createView(other.port, "b")).toMatchObject({ ok: true });

		await close(stopped.port, "a", true);

		expect(retirements()).toBe(0);
		expect(
			await request(other.port, { kind: "call", viewId: "b", method: "navigate", args: ["about:blank"] }),
		).toMatchObject({
			ok: true,
		});
		await close(other.port, "b", true);
		expect(retirements()).toBe(1);
		stopped.port.close();
		other.port.close();
	});
});
