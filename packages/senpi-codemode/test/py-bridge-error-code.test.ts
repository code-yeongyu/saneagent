import { describe, expect, it } from "vitest";
import { validateBridgeMessage } from "../src/bridge/protocol.ts";
import { hasPython3, liveKernel, runCell } from "./py-kernel/fixtures.ts";

const pythonAvailable = await hasPython3();

describe("Python bridge error code normalization and invalid result settlement (K4, #8019)", () => {
	it("reports the failing field instead of init properties when a result frame fails validation", () => {
		const numericCode = validateBridgeMessage({
			type: "result",
			cellId: "c1",
			ok: false,
			error: { message: "Forbidden", code: 403 },
			durationMs: 1,
		});
		expect(numericCode.ok).toBe(false);
		if (!numericCode.ok) {
			expect(numericCode.error.code).toBe("invalid_message");
			expect(numericCode.error.message).toContain("/error/code");
			expect(numericCode.error.message).not.toContain("sessionId");
		}

		const badDuration = validateBridgeMessage({
			type: "result",
			cellId: "c2",
			ok: true,
			durationMs: "fast",
		});
		expect(badDuration.ok).toBe(false);
		if (!badDuration.ok) {
			expect(badDuration.error.message).toContain("/durationMs");
			expect(badDuration.error.message).not.toContain("sessionId");
		}
	});

	describe.skipIf(!pythonAvailable)("real Python kernel", () => {
		it("settles HTTPError with numeric code immediately and preserves globals across cells", async () => {
			const kernel = await liveKernel();
			try {
				const setup = await runCell(kernel, 'kept_global = "alive"');
				expect(setup.ok).toBe(true);

				const startedAt = performance.now();
				const intCode = await kernel.run({
					cellId: "repro-httperror-int",
					code: [
						"from urllib.error import HTTPError",
						'print("REPRO_HTTPERROR_INT", flush=True)',
						'raise HTTPError("https://example.invalid/probe", 403, "Forbidden", {}, None)',
					].join("\n"),
					timeoutMs: 3_000,
				});
				const elapsedMs = performance.now() - startedAt;

				expect(intCode.ok).toBe(false);
				if (!intCode.ok) {
					expect(intCode.error.name).toBe("HTTPError");
					expect(intCode.error.message).toContain("HTTP Error 403: Forbidden");
					expect(intCode.error.code).toBe("403");
				}
				expect(elapsedMs).toBeLessThan(1_000);

				const strCode = await kernel.run({
					cellId: "repro-httperror-str",
					code: [
						"from urllib.error import HTTPError",
						'err = HTTPError("https://example.invalid/probe", 403, "Forbidden", {}, None)',
						"err.code = str(err.code)",
						"raise err",
					].join("\n"),
					timeoutMs: 3_000,
				});
				expect(strCode.ok).toBe(false);
				if (!strCode.ok) {
					expect(strCode.error.message).toContain("HTTP Error 403: Forbidden");
					expect(strCode.error.code).toBe("403");
				}

				const after = await runCell(kernel, "kept_global");
				expect(after).toMatchObject({ ok: true, valueRepr: "'alive'" });
			} finally {
				await kernel.close();
			}
		});

		it("ends a cell immediately with a named bridge error on an invalid result frame and keeps globals", async () => {
			const kernel = await liveKernel();
			try {
				expect((await runCell(kernel, "surviving_value = 777")).ok).toBe(true);

				const startedAt = performance.now();
				const invalid = await kernel.run({
					cellId: "invalid-result-frame",
					code: [
						"import json, sys",
						'sys.__stdout__.write(json.dumps({"type": "result", "cellId": "invalid-result-frame", "ok": False, "error": {"message": "raw", "code": 403}, "durationMs": 1}) + "\\n")',
						"sys.__stdout__.flush()",
					].join("\n"),
					timeoutMs: 3_000,
				});
				const elapsedMs = performance.now() - startedAt;

				expect(invalid.ok).toBe(false);
				if (!invalid.ok) {
					expect(invalid.error.name).toBe("BridgeProtocolError");
					expect(invalid.error.code).toBe("invalid_bridge_frame");
					expect(invalid.error.message).toContain("/error/code");
					expect(invalid.error.message).not.toContain("sessionId");
				}
				expect(elapsedMs).toBeLessThan(1_000);

				const after = await runCell(kernel, "surviving_value");
				expect(after).toMatchObject({ ok: true, valueRepr: "777" });
			} finally {
				await kernel.close();
			}
		});
	});
});
