import { describe, expect, test, vi } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

type QueuedMessages = {
	steering: string[];
	followUp: string[];
};

type RestoreQueuedMessagesToEditorThis = {
	clearAllQueues: () => QueuedMessages;
	updatePendingMessagesDisplay: () => void;
	editor: {
		getText: () => string;
		setText: (text: string) => void;
	};
	session: {
		abort: () => Promise<void> | void;
	};
};

function prototypeMethod<This, Args extends unknown[], Result>(name: string) {
	const method = Object.getOwnPropertyDescriptor(InteractiveMode.prototype, name)?.value as
		| ((this: This, ...args: Args) => Result)
		| undefined;
	if (!method) throw new Error(`${name} is missing`);
	return (fakeThis: This, ...args: Args): Result => method.call(fakeThis, ...args);
}

const restoreQueuedMessagesToEditor = prototypeMethod<
	RestoreQueuedMessagesToEditorThis,
	[options?: { currentText?: string }],
	number
>("restoreQueuedMessagesToEditor");

describe("InteractiveMode.restoreQueuedMessagesToEditor", () => {
	test("hands queued messages back to the editor without aborting the run", () => {
		const abort = vi.fn<() => void>();
		const setText = vi.fn<(text: string) => void>();
		const updatePendingMessagesDisplay = vi.fn<() => void>();
		const fakeThis = {
			clearAllQueues: () => ({
				steering: ["Steering message"],
				followUp: ["Follow-up message"],
			}),
			updatePendingMessagesDisplay,
			editor: {
				getText: () => "current draft",
				setText,
			},
			session: { abort },
		} satisfies RestoreQueuedMessagesToEditorThis;

		const restoredCount = restoreQueuedMessagesToEditor(fakeThis);

		expect(restoredCount).toBe(2);
		expect(setText).toHaveBeenCalledWith("Steering message\n\nFollow-up message\n\ncurrent draft");
		expect(updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
		expect(abort).not.toHaveBeenCalled();
	});
});
