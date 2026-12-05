import { describe, expect, it } from "vitest";
import {
	cleanStepText,
	extractDoneSteps,
	extractTodoItems,
	isSafeCommand,
	markCompletedSteps,
	type TodoItem,
} from "../examples/extensions/plan-mode/utils.ts";

describe("isSafeCommand", () => {
	it.each([
		// read commands
		"ls -la",
		"cat file.txt",
		"head -n 10 file.txt",
		"tail -f log.txt",
		"grep pattern file",
		"find . -name '*.ts'",
		// git read commands
		"git status",
		"git log --oneline",
		"git diff",
		"git branch",
		// npm/yarn read commands
		"npm list",
		"npm outdated",
		"yarn info react",
		// other safe commands
		"pwd",
		"echo hello",
		"wc -l file.txt",
		"du -sh .",
		"df -h",
	])("allows %s", (command) => {
		expect(isSafeCommand(command)).toBe(true);
	});

	it.each([
		// file modification
		"rm file.txt",
		"rm -rf dir",
		"mv old new",
		"cp src dst",
		"mkdir newdir",
		"touch newfile",
		// git writes
		"git add .",
		"git commit -m 'msg'",
		"git push",
		"git checkout main",
		"git reset --hard",
		// package manager installs
		"npm install lodash",
		"yarn add react",
		"pip install requests",
		"brew install node",
		// redirects
		"echo hello > file.txt",
		"cat foo >> bar",
		">file.txt",
		// dangerous commands
		"sudo rm -rf /",
		"kill -9 1234",
		"reboot",
		// editors
		"vim file.txt",
		"nano file.txt",
		"code .",
	])("blocks %s", (command) => {
		expect(isSafeCommand(command)).toBe(false);
	});

	describe("edge cases", () => {
		it("requires command to be in safe list (not just non-destructive)", () => {
			expect(isSafeCommand("unknown-command")).toBe(false);
			expect(isSafeCommand("my-script.sh")).toBe(false);
		});

		it("handles commands with leading whitespace", () => {
			expect(isSafeCommand("  ls -la")).toBe(true);
			expect(isSafeCommand("  rm file")).toBe(false);
		});
	});
});

describe("cleanStepText", () => {
	it("removes markdown bold/italic", () => {
		expect(cleanStepText("**bold text**")).toBe("Bold text");
		expect(cleanStepText("*italic text*")).toBe("Italic text");
	});

	it("removes markdown code", () => {
		expect(cleanStepText("run `npm install`")).toBe("Npm install"); // "run" is stripped as action word
		expect(cleanStepText("check the `config.json` file")).toBe("Config.json file");
	});

	it("removes leading action words", () => {
		expect(cleanStepText("Create the new file")).toBe("New file");
		expect(cleanStepText("Run the tests")).toBe("Tests");
		expect(cleanStepText("Check the status")).toBe("Status");
	});

	it("capitalizes first letter", () => {
		expect(cleanStepText("update config")).toBe("Config");
	});

	it("truncates long text", () => {
		const longText = "This is a very long step description that exceeds the maximum allowed length for display";
		const result = cleanStepText(longText);
		expect(result.length).toBe(50);
		expect(result.endsWith("...")).toBe(true);
	});

	it("normalizes whitespace", () => {
		expect(cleanStepText("multiple   spaces   here")).toBe("Multiple spaces here");
	});
});

describe("extractTodoItems", () => {
	it("extracts numbered items after Plan: header", () => {
		const message = `Here's what we'll do:

Plan:
1. First step here
2. Second step here
3. Third step here`;

		const items = extractTodoItems(message);
		expect(items).toHaveLength(3);
		expect(items[0].step).toBe(1);
		expect(items[0].text).toBe("First step here");
		expect(items[0].completed).toBe(false);
	});

	it("handles bold Plan header", () => {
		const message = `**Plan:**
1. Do something`;

		const items = extractTodoItems(message);
		expect(items).toHaveLength(1);
	});

	it("handles parenthesis-style numbering", () => {
		const message = `Plan:
1) First item
2) Second item`;

		const items = extractTodoItems(message);
		expect(items).toHaveLength(2);
	});

	it("returns empty array without Plan header", () => {
		const message = `Here are some steps:
1. First step
2. Second step`;

		const items = extractTodoItems(message);
		expect(items).toHaveLength(0);
	});

	it("filters out short items", () => {
		const message = `Plan:
1. OK
2. This is a proper step`;

		const items = extractTodoItems(message);
		expect(items).toHaveLength(1);
		expect(items[0].text).toContain("proper");
	});

	it("filters out code-like items", () => {
		const message = `Plan:
1. \`npm install\`
2. Run the build process`;

		const items = extractTodoItems(message);
		expect(items).toHaveLength(1);
	});
});

describe("extractDoneSteps", () => {
	it.each([
		["a single marker", "I've completed the first step [DONE:1]", [1]],
		["multiple markers", "Did steps [DONE:1] and [DONE:2] and [DONE:3]", [1, 2, 3]],
		["markers in any case", "[done:1] [DONE:2] [Done:3]", [1, 2, 3]],
		["no markers", "No markers here", []],
		["malformed markers next to a valid one", "[DONE:abc] [DONE:] [DONE:1]", [1]],
	])("extracts the step numbers from %s", (_case, message, steps) => {
		expect(extractDoneSteps(message)).toEqual(steps);
	});
});

describe("markCompletedSteps", () => {
	it("marks matching items as completed", () => {
		const items: TodoItem[] = [
			{ step: 1, text: "First", completed: false },
			{ step: 2, text: "Second", completed: false },
			{ step: 3, text: "Third", completed: false },
		];

		const count = markCompletedSteps("[DONE:1] [DONE:3]", items);

		expect(count).toBe(2);
		expect(items[0].completed).toBe(true);
		expect(items[1].completed).toBe(false);
		expect(items[2].completed).toBe(true);
	});

	it("returns count of completed items", () => {
		const items: TodoItem[] = [{ step: 1, text: "First", completed: false }];

		expect(markCompletedSteps("[DONE:1]", items)).toBe(1);
		expect(markCompletedSteps("no markers", items)).toBe(0);
	});

	it("ignores markers for non-existent steps", () => {
		const items: TodoItem[] = [{ step: 1, text: "First", completed: false }];

		const count = markCompletedSteps("[DONE:99]", items);

		expect(count).toBe(1); // Still counts the marker found
		expect(items[0].completed).toBe(false); // But doesn't mark anything
	});

	it("doesn't double-complete already completed items", () => {
		const items: TodoItem[] = [{ step: 1, text: "First", completed: true }];

		markCompletedSteps("[DONE:1]", items);
		expect(items[0].completed).toBe(true);
	});
});
