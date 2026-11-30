import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inlineLocalImages, type OpenImageFile } from "../../../src/extensions/html-render/images.ts";
import { writeHtmlPage } from "../../../src/extensions/html-render/tool.ts";

// senpi#2840: the local-image size check and the read were separate steps, so an image that grew
// after its stat was read whole before the cap refused it; and the page filename carried only
// millisecond time, so two same-title pages written in the same millisecond overwrote each other.
// The image is read through the descriptor `inlineLocalImages` opens, so counting the bytes served
// through that descriptor shows whether the read stopped at the cap.

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TEN_MIB = 10 * 1024 * 1024;

/** Opens images on the real filesystem and adds every byte read through their descriptors to `served.bytes`. */
function countingOpen(served: { bytes: number }): OpenImageFile {
	return async (path) => {
		const handle = await open(path, "r");
		return {
			async read(buffer, offset, length, position) {
				const result = await handle.read(buffer, offset, length, position);
				served.bytes += result.bytesRead;
				return result;
			},
			close: () => handle.close(),
		};
	};
}

describe("senpi#2840: show_html_page image reads and page writes", () => {
	let tempDir: string;
	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "senpi-2840-"));
	});
	afterEach(() => {
		vi.useRealTimers();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("refuses an image that grows past the size cap without reading it whole", async () => {
		// The file is already past the cap when it is opened, as an image that grew after a size check would be.
		const grewPath = join(tempDir, "grew.png");
		writeFileSync(grewPath, Buffer.concat([PNG_HEAD, Buffer.alloc(TEN_MIB + 512 * 1024, 1)]));
		const served = { bytes: 0 };

		await expect(inlineLocalImages(`<img src="${grewPath}">`, countingOpen(served))).rejects.toThrow(
			/at most 10 MiB/,
		);

		expect(served.bytes).toBe(TEN_MIB + 1);
	});

	it("keeps two same-title pages written in the same millisecond as separate files", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-11-22T10:00:00.000Z"));

		const [first, second] = await Promise.all([
			writeHtmlPage({ html: "<p>first page</p>", title: "Same title" }, tempDir, false),
			writeHtmlPage({ html: "<p>second page</p>", title: "Same title" }, tempDir, false),
		]);

		expect(first.details.path).not.toBe(second.details.path);
		expect(readFileSync(first.details.path, "utf8")).toContain("<p>first page</p>");
		expect(readFileSync(second.details.path, "utf8")).toContain("<p>second page</p>");
		expect(readdirSync(join(tempDir, ".senpi/html-pages"))).toHaveLength(2);
	});
});
