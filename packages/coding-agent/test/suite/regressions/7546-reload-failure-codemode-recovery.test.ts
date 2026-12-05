import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import senpiCodemode from "../../../../senpi-codemode/src/index.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../../utilities.ts";
import { createHarness, type Harness } from "../harness.ts";

function hasPython3(): boolean {
	try {
		execFileSync("python3", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

describe("AgentSession failed reload preserves extension lifecycle and codemode eval (K6, #7546)", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		await Promise.all(harnesses.splice(0).map((harness) => harness.cleanup()));
	});

	it("keeps eval working across JS, JS reset:true, and Python after a failed resourceLoader.reload()", async () => {
		const lifecycleEvents: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_shutdown", (event) => {
						lifecycleEvents.push(`shutdown:${event.reason ?? "none"}`);
					});
					pi.on("session_start", (event) => {
						lifecycleEvents.push(`start:${event.reason ?? "none"}`);
					});
				},
				(pi) => senpiCodemode(pi),
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });

		const evalBefore = await harness.session.executeTool("eval", {
			language: "js",
			code: "40 + 2",
			summary: "before failed reload",
		});
		expect(evalBefore.content[0]?.type === "text" ? evalBefore.content[0].text : "").toContain("42");

		const reloadSpy = vi
			.spyOn(harness.session.resourceLoader, "reload")
			.mockRejectedValueOnce(new Error("resource reload timed out (injected)"));

		await expect(harness.session.reload()).rejects.toThrow("resource reload timed out (injected)");
		reloadSpy.mockRestore();

		expect(lifecycleEvents.at(-2)).toBe("shutdown:reload");
		expect(lifecycleEvents.at(-1)).toBe("start:reload");

		const jsAfter = await harness.session.executeTool("eval", {
			language: "js",
			code: "40 + 2",
			summary: "js after failed reload",
		});
		expect(jsAfter.content[0]?.type === "text" ? jsAfter.content[0].text : "").toContain("42");

		const jsResetAfter = await harness.session.executeTool("eval", {
			language: "js",
			code: "40 + 2",
			reset: true,
			summary: "js reset after failed reload",
		});
		expect(jsResetAfter.content[0]?.type === "text" ? jsResetAfter.content[0].text : "").toContain("42");

		if (hasPython3()) {
			const pyAfter = await harness.session.executeTool("eval", {
				language: "py",
				code: "40 + 2",
				summary: "py after failed reload",
			});
			expect(pyAfter.content[0]?.type === "text" ? pyAfter.content[0].text : "").toContain("42");
		}

		await harness.session.dispose();
		expect(lifecycleEvents.at(-1)).toBe("shutdown:quit");
		await expect(
			harness.session.executeTool("eval", {
				language: "js",
				code: "40 + 2",
				summary: "after dispose",
			}),
		).rejects.toThrow(/disposed|stale/iu);
	});

	it("emits paired session_start(reload) even on headless reload without bindExtensions", async () => {
		const events: string[] = [];
		const makeExtensions = async () =>
			await createTestExtensionsResult([
				(pi) => {
					pi.on("session_shutdown", (event) => {
						events.push(`shutdown:${event.reason ?? "none"}`);
					});
					pi.on("session_start", (event) => {
						events.push(`start:${event.reason ?? "none"}`);
					});
				},
				(pi) => senpiCodemode(pi),
			]);
		let current = await makeExtensions();
		const baseLoader = createTestResourceLoader();
		const resourceLoader = {
			...baseLoader,
			getExtensions: () => current,
			reload: async () => {
				current = await makeExtensions();
			},
		};
		const harness = await createHarness({ resourceLoader });
		harnesses.push(harness);

		await harness.session.reload();

		expect(events).toEqual(["shutdown:reload", "start:reload"]);
		const after = await harness.session.executeTool("eval", {
			language: "js",
			code: "40 + 2",
			summary: "headless after reload",
		});
		expect(after.content[0]?.type === "text" ? after.content[0].text : "").toContain("42");
	});
});
