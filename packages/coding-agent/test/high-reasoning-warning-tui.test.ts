import { beforeAll, describe, expect, test, vi } from "vitest";
import { Container } from "../../tui/src/tui.ts";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function renderAll(container: Container, width = 220): string {
	return container.children.flatMap((child) => child.render(width)).join("\n");
}

describe("InteractiveMode.showHighReasoningWarning", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	test.each([
		["gpt-5.6-sol", "xhigh"],
		["openai/gpt-5.6-sol-pro", "max"],
	] as const)("renders a scary warning box naming %s at %s and urging ultrabrain", (modelId, thinkingLevel) => {
		const fakeThis = {
			chatContainer: new Container(),
			toolOutputExpanded: false,
			ui: { requestRender: vi.fn() },
			showNoticeBox(spec: unknown): void {
				(InteractiveMode as any).prototype.showNoticeBox.call(fakeThis, spec);
			},
		};

		const event = {
			type: "high_reasoning_warning",
			modelId,
			provider: "openai",
			thinkingLevel,
		} as Extract<AgentSessionEvent, { type: "high_reasoning_warning" }>;

		(
			InteractiveMode as unknown as { prototype: { showHighReasoningWarning(this: unknown, event: unknown): void } }
		).prototype.showHighReasoningWarning.call(fakeThis, event);

		expect(fakeThis.chatContainer.children).toHaveLength(2);
		const rendered = stripAnsi(renderAll(fakeThis.chatContainer));
		expect(rendered).toMatch(/WARNING/i);
		expect(rendered).toContain(modelId);
		expect(rendered).toContain(thinkingLevel);
		expect(rendered).toMatch(/ultrabrain/i);
		expect(rendered).toMatch(/responsibilit/i);
		expect(rendered).toMatch(/stop|loop/i);
	});
});
