import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import codemode from "../../../senpi-codemode/src/index.ts";
import { createInterpreterDetector } from "../../../senpi-codemode/src/interpreters/detect.ts";
import { createHarness, getToolResult } from "./harness.ts";
import type { ExtensionToolContext } from "../../src/core/extensions/types.ts";

// #8085: unlike an extension driver calling ctx.executeTool, the real eval manager uses pi.executeTool.
const python = await createInterpreterDetector().detect("py");
const fixtures = {
	js: 'for (let i=0; i<3; i++) { const r=await tool.read({path:"one.txt"}); if (!r.text.includes("hello")) throw Error("unexpected read"); } print(12345)',
	py: 'for i in range(3):\n    assert "hello" in tool.read({"path":"one.txt"})["text"]\nprint(12345)',
};

it.skipIf(!python.ok)("a detached JS cell cannot record its late read on an overlapping Python eval", async () => {
	const parked = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const lateRead = Promise.withResolvers<void>();
	const harness = await createHarness({
		extensionFactories: [
			codemode,
			(pi) => {
				pi.registerTool({
					name: "parity_signal",
					label: "signal",
					description: "Coordinate fixture cells",
					parameters: Type.Object({ step: Type.String() }),
					execute: async (_id, { step }) => {
						if (step === "park") {
							parked.resolve();
							await release.promise;
						}
						if (step === "resume") {
							release.resolve();
							await lateRead.promise;
						}
						if (step === "done") lateRead.resolve();
						return { content: [], details: {} };
					},
				});
			},
		],
	});
	try {
		for (const name of ["late", "current"]) await writeFile(join(harness.tempDir, `${name}.txt`), name);
		await harness.session.bindExtensions({ mode: "rpc" });
		const issue = (language: "js" | "py", code: string) =>
			fauxAssistantMessage(
				fauxToolCall(
					"eval",
					{
						language,
						code,
						summary: "Observe cell scope",
					},
					{ id: language },
				),
				{ stopReason: "toolUse" },
			);
		harness.setResponses([
			issue(
				"js",
				'await tool.parity_signal({step:"park"}); await tool.read({path:"late.txt"}); await tool.parity_signal({step:"done"})',
			),
			issue(
				"py",
				'tool.parity_signal({"step":"resume"})\nassert "current" in tool.read({"path":"current.txt"})["text"]',
			),
			fauxAssistantMessage("done"),
		]);
		const running = harness.session.prompt("start");
		await Promise.race([
			parked.promise,
			running.then(() => {
				throw Error("first cell never parked");
			}),
		]);
		await harness.session.steer("continue in Python");
		await running;
		const current = getToolResult(harness, "eval");
		expect(current.toolCallId).toBe("py");
		expect(current.isError).toBe(false);
		expect(current.nestedCalls?.calls.map((call) => call.arguments)).toEqual([
			{ step: "resume" },
			{ path: "current.txt" },
		]);
	} finally {
		release.resolve();
		lateRead.resolve();
		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		harness.cleanup();
	}
});

it("keeps a settled invocation out of a later message that reuses its call id", async () => {
	let retained: ExtensionToolContext["executeSessionTool"];
	const harness = await createHarness({
		extensionFactories: [
			(pi) => {
				pi.registerTool({
					name: "hold_parent",
					label: "parent",
					description: "Capture a bound session executor",
					parameters: Type.Object({ first: Type.Boolean() }),
					execute: async (_id, { first }, _signal, _update, ctx) => {
						if (!ctx.executeSessionTool) throw new Error("missing bound session executor");
						if (first) retained = ctx.executeSessionTool;
						else {
							if (!retained) throw new Error("first call did not capture its executor");
							await retained("read", { path: "old.txt" });
							await ctx.executeSessionTool("read", { path: "new.txt" });
						}
						return { content: [], details: {} };
					},
				});
			},
		],
	});
	try {
		for (const name of ["old", "new"]) await writeFile(join(harness.tempDir, `${name}.txt`), name);
		await harness.session.bindExtensions({});
		for (const first of [true, false]) {
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("hold_parent", { first }, { id: "reused" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("fixture");
		}
		const message = getToolResult(harness, "hold_parent");
		expect(message.isError).toBe(false);
		expect(message.nestedCalls?.calls.map((call) => call.arguments)).toEqual([{ path: "new.txt" }]);
	} finally {
		harness.cleanup();
	}
});
for (const language of ["js", "py"] as const)
	it.skipIf(language === "py" && !python.ok)(
		`retains a staged record for each real read issued by ${language} eval`,
		async () => {
			const h = await createHarness({ extensionFactories: [codemode] });
			try {
				await writeFile(join(h.tempDir, "one.txt"), "hello\n");
				await h.session.bindExtensions({ mode: "print" });
				h.setResponses([
					fauxAssistantMessage(
						fauxToolCall(
							"eval",
							{
								language,
								code: fixtures[language],
								summary: "Read the fixture three times",
							},
							{ id: "eval-parent" },
						),
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("done"),
				]);
				await h.session.prompt("fixture");
				const message = getToolResult(h, "eval");
				expect(message.content).toContainEqual({ type: "text", text: "12345" });
				const calls = message.nestedCalls?.calls;
				expect(calls).toHaveLength(3);
				for (const call of calls ?? []) {
					expect(call).toMatchObject({
						name: "read",
						status: "ok",
						preflightMs: expect.any(Number),
						executeMs: expect.any(Number),
						afterMs: expect.any(Number),
					});
					expect(
						Math.abs(
							(call.preflightMs ?? NaN) +
								(call.executeMs ?? NaN) +
								(call.afterMs ?? NaN) -
								(call.durationMs ?? NaN),
						),
					).toBeLessThanOrEqual(1);
				}
			} finally {
				await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				h.cleanup();
			}
		},
	);
