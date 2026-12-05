import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";

/**
 * Tests for truncateToWidth behavior with Unicode characters.
 *
 * These tests verify that truncateToWidth properly handles text with
 * Unicode characters that have different byte vs display widths.
 */
describe("truncateToWidth", () => {
	// Each width leaves 2 columns for the cursor.
	it.each([
		// a checkmark (✔) whose display width differs from its byte length
		["Unicode symbols", '✔ script to run › dev $ concurrently "vite" "node --import tsx ./', 67],
		["emoji", "🎉 Celebration! 🚀 Launch 📦 Package ready for deployment now", 40],
		["mixed ASCII and wide characters", "Hello 世界 Test 你好 More text here that is long", 30],
	])("keeps a message with %s within the width", (_case, message, width) => {
		const maxMsgWidth = width - 2;

		expect(visibleWidth(truncateToWidth(message, maxMsgWidth))).toBeLessThanOrEqual(maxMsgWidth);
	});

	it("should not truncate messages that fit", () => {
		const message = "Short message";
		const width = 50;
		const maxMsgWidth = width - 2;

		const truncated = truncateToWidth(message, maxMsgWidth);

		expect(truncated).toBe(message);
		expect(visibleWidth(truncated)).toBeLessThanOrEqual(maxMsgWidth);
	});

	it("should add ellipsis when truncating", () => {
		const message = "This is a very long message that needs to be truncated";
		const width = 30;
		const maxMsgWidth = width - 2;

		const truncated = truncateToWidth(message, maxMsgWidth);

		expect(truncated).toContain("...");
		expect(visibleWidth(truncated)).toBeLessThanOrEqual(maxMsgWidth);
	});

	it("should handle the exact crash case from issue report", () => {
		// Terminal width was 67, line had visible width 68
		// The problematic text contained "✔" and "›" characters
		const message = '✔ script to run › dev $ concurrently "vite" "node --import tsx ./server.ts"';
		const terminalWidth = 67;
		const cursorWidth = 2; // "› " or "  "
		const maxMsgWidth = terminalWidth - cursorWidth;

		const truncated = truncateToWidth(message, maxMsgWidth);
		const finalWidth = visibleWidth(truncated);

		// The final line (cursor + message) must not exceed terminal width
		expect(finalWidth + cursorWidth).toBeLessThanOrEqual(terminalWidth);
	});
});
