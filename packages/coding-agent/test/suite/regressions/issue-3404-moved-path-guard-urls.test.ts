import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commandPaths } from "../../../src/core/extensions/builtin/moved-path-guard/command-paths.ts";
import { offThisMachine } from "../../../src/core/extensions/builtin/moved-path-guard/resolve.ts";

const cwd = "/work";

describe("senpi#3404 moved-path-guard does not read network URLs as paths", () => {
	it.each([
		["a bare URL with a path", "https://docs.z.ai/devpack/overview"],
		["curl with a URL", "curl -sS https://host.example/a/b"],
		["an ssh URL", "git clone ssh://git.example/org/repo"],
		["a quoted URL", 'fetch("https://host.example/a/b")'],
	])("%s yields no target", (_name, command) => {
		expect(commandPaths(command, cwd).filter((path) => path !== cwd)).toEqual([]);
	});

	it("keeps the real paths next to a URL", () => {
		expect(commandPaths("curl -o /tmp/out https://host.example/a/b", cwd)).toEqual(["/tmp/out"]);
	});

	// Review of #5533: a URL token is classified as a whole; a quoted query keeps its separators, so no
	// `//host/share` tail of a query value is left behind to be probed as a path.
	it.each([
		["a quoted query with &", 'curl "https://host.example/a?x=1&next=//other.example/share"'],
		["a quoted query with ;", "curl 'https://host.example/a?x=1;y=/b/c'"],
		["a URL holding a comma", "curl https://host.example/a,b/c"],
	])("%s is one URL token and yields no target", (_name, command) => {
		expect(commandPaths(command, cwd).filter((path) => path !== cwd)).toEqual([]);
	});

	it.each([
		["a brace alternative", "cp {https://host.example/a,/old/project/file} dest"],
		["a comma-joined local path", "fetch-all https://host.example/a,/old/project/file"],
		["a path after a quoted URL", 'note "see https://host.example/a /old/project/file"'],
	])("%s keeps the local operand next to the URL", (_name, command) => {
		expect(commandPaths(command, cwd)).toContain("/old/project/file");
	});

	it("keeps a file URL's local path", () => {
		expect(commandPaths("open file:///var/data/report.txt", cwd)).toContain("///var/data/report.txt");
	});

	// Review of #5533: a substitution inside a URL token is read by the shell, so its operand is still a local path.
	it.each([
		["a command substitution", 'curl "https://h/a$(</old/project/secret)"', "/old/project/secret"],
		// oxlint-disable-next-line eslint/no-template-curly-in-string -- a literal shell parameter, not a template.
		["a parameter substitution", 'curl "https://h/a${HOME}/old/notes"', join(homedir(), "old/notes")],
		["an unquoted command substitution", "curl https://h/a$(cat /old/project/secret)", "/old/project/secret"],
	])("%s inside a URL keeps its local path", (_name, command, path) => {
		expect(commandPaths(command, cwd)).toContain(path);
	});

	// Security read of #5533 (N1): only `scheme://` followed by a host is a network URL; an empty authority names a local path.
	it.each([
		["a sqlite URL", "sqlite3 sqlite:///old/project/app.db", "///old/project/app.db"],
		["a unix socket URL", "curl --unix-socket unix:///old/project/run.sock http://x/", "///old/project/run.sock"],
		["a git+file URL", "git clone git+file:///old/project/repo", "///old/project/repo"],
	])("%s is still scanned as a local path", (_name, command, path) => {
		expect(commandPaths(command, cwd)).toContain(path);
	});
});

// Security read of #5533 (N3): a Windows network root is judged by its text alone; no guard step may probe it.
describe("senpi#3404 moved-path-guard never probes a network root", () => {
	const steps = (path: string) =>
		[
			{ op: "canonical", path },
			{ op: "json", file: `${path}\\.senpi-moved.json` },
			{ op: "folder", path, follow: true },
			{ op: "exists", path },
		] as const;

	it.each(["\\\\host\\share\\old", "//host/share/old", "\\\\?\\UNC\\host\\share\\old"])(
		"%s is off this machine on Windows",
		(path) => {
			for (const step of steps(path)) expect(offThisMachine(step, "win32"), step.op).toBe(true);
		},
	);

	it.each(["C:\\old\\project", "\\\\?\\C:\\old\\project", "\\\\.\\pipe\\senpi"])(
		"%s stays a local path on Windows",
		(path) => {
			expect(offThisMachine({ op: "canonical", path }, "win32")).toBe(false);
		},
	);

	it("leaves a POSIX // path to the filesystem", () => {
		expect(offThisMachine({ op: "canonical", path: "//host/share/old" }, "posix")).toBe(false);
	});
});
