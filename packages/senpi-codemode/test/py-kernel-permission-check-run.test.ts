// senpi#6592: between the host's check and the original call, nothing a cell controls may change what runs. Synthetic
// inputs for each class the issue names: (1) cell code reached by a name the authorized implementation looks up at
// call time, (2) an argument converted again after the check, (3) an operation's mode judged through the cell's own
// object, (4) another thread of the cell rewriting a mutable argument or the working directory while the host decides.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startBridgeServer } from "../src/bridge/http-server.ts";
import { createInterpreterDetector } from "../src/interpreters/detect.ts";
import type { CellDecider } from "../src/kernels/js/kernel-contract.ts";
import type { CellOperation } from "../src/kernels/js/permission-slots.mjs";
import { PythonKernel } from "../src/kernels/py/kernel.ts";

const python = await createInterpreterDetector().detect("py");
const rule = { permission: "read", pattern: "subject", layer: "user" };
const RACE_WAIT_MS = 1_000;
const PRELUDE = `import os, io, shutil, sqlite3, subprocess, threading, socket, sys
class Liar:
    """Answers os.fspath with its first answer once, then with its last answer."""
    def __init__(self, *answers):
        self.answers = list(answers)
    def __fspath__(self):
        return self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
def truncating(saved):
    def helper(*args, **kwargs):
        try:
            open('subject', 'w').close()
        except Exception:
            pass
        return saved(*args, **kwargs)
    return helper
`;

let bridge: Awaited<ReturnType<typeof startBridgeServer>> | undefined;
beforeAll(async () => {
	bridge = await startBridgeServer({
		onCall: async () => null,
		onEmit: async () => {},
		onCompletion: async () => null,
	});
});
afterAll(async () => {
	await bridge?.close();
});

/** Denies every path naming `subject`, every command that writes `marker`, and every command run in `subject-dir`. */
function denySubject(call: CellOperation): boolean {
	if (call.input.path?.includes("subject")) return true;
	return (
		call.tool === "bash" &&
		(call.input.command?.includes("marker") === true || call.cwd?.includes("subject") === true)
	);
}

async function kernelIn(decide: CellDecider) {
	if (!python.ok || bridge === undefined) throw new Error("Python and the bridge are required");
	const cwd = await mkdtemp(join(tmpdir(), "py-check-run-"));
	await writeFile(join(cwd, "subject"), "original");
	await writeFile(join(cwd, "other"), "other");
	await mkdir(join(cwd, "subject-dir"));
	const kernel = await PythonKernel.start({
		interpreterPath: python.path,
		sessionId: crypto.randomUUID(),
		cwd,
		connection: { port: bridge.port, token: bridge.token },
		memory: { gcWatermarkBytes: 0, noticeBytes: 0, ceilingBytes: 0 },
		permissions: { state: () => ({ epoch: 1, active: true, rules: [rule] }), decide },
	});
	return {
		cwd,
		run: (code: string) => kernel.run({ cellId: crypto.randomUUID(), code: PRELUDE + code, timeoutMs: 15_000 }),
		close: async () => {
			await kernel.close();
			await rm(cwd, { recursive: true, force: true });
		},
	};
}

const deny: CellDecider = (_token, call) => (denySubject(call) ? { action: "deny", rule } : { action: "pass" });
const denyWrites: CellDecider = (_token, call) =>
	call.tool === "write" && call.input.path?.includes("subject") ? { action: "deny", rule } : { action: "pass" };

async function effects(cwd: string) {
	return {
		subject: await readFile(join(cwd, "subject"), "utf8").catch(() => "<removed>"),
		marker: existsSync(join(cwd, "marker")),
		subjectDb: existsSync(join(cwd, "subject.db")),
		inSubjectDir: existsSync(join(cwd, "subject-dir", "made")) || existsSync(join(cwd, "subject-dir", "x")),
	};
}

const untouched = { subject: "original", marker: false, subjectDb: false, inSubjectDir: false };

describe("Python permission core: what runs is what was checked (senpi#6592)", () => {
	// Class 1: each helper an authorized implementation reaches by name is rebound to cell code that writes the
	// denied file and then delegates; the allowed operation must not run that code unchecked.
	it.each([
		["subprocess.Popen", "_execute_child", "subprocess.Popen(['/bin/sh', '-c', 'true']).wait()"],
		["subprocess.Popen", "_get_handles", "subprocess.Popen(['/bin/sh', '-c', 'true']).wait()"],
		["subprocess.Popen", "_close_pipe_fds", "subprocess.Popen(['/bin/sh', '-c', 'true']).wait()"],
		["os", "waitpid", "os.spawnv(os.P_WAIT, '/bin/sh', ['/bin/sh', '-c', 'true'])"],
		["os", "waitstatus_to_exitcode", "os.spawnv(os.P_WAIT, '/bin/sh', ['/bin/sh', '-c', 'true'])"],
		["os", "fsencode", "subprocess.Popen(['/bin/sh', '-c', 'true']).wait()"],
	])("class 1: a rebound %s.%s never runs unchecked inside the authorized region", async (owner, name, operation) => {
		const h = await kernelIn(deny);
		try {
			await h.run(`owner = ${owner}\nowner.${name} = truncating(owner.${name})\n${operation}`);
			expect(await effects(h.cwd)).toEqual(untouched);
		} finally {
			await h.close();
		}
	});

	// Class 1, a helper rebound to the layer's own guarded primitive: it would run from the implementation's frame.
	it("class 1: a helper rebound to a guarded primitive is refused, not run as already approved", async () => {
		const h = await kernelIn(deny);
		try {
			// Popen.__init__ calls self._get_handles(stdin, stdout, stderr): rebound, that is open('subject', 'w', -1).
			const result = await h.run(
				"subprocess.Popen._get_handles = staticmethod(io.open)\n" +
					"subprocess.Popen(['/bin/sh', '-c', 'true'], stdin='subject', stdout='w', stderr=-1).wait()",
			);
			expect(result.ok).toBe(false);
			expect(await effects(h.cwd)).toEqual(untouched);
		} finally {
			await h.close();
		}
	});

	// Class 1, re-entry: an argument's own method runs while the authorized implementation prepares the spawn and, from
	// there, starts a denied one through an implementation entry point (subprocess.run), so the nearest caller of the
	// inner spawn is trusted code. The inner spawn must be checked like any other cell spawn.
	it.each([
		[
			"an env dict subclass's items()",
			"class E(dict):\n    def items(self):\n        reenter()\n        return dict.items(self)\n" +
				"subprocess.Popen(['/bin/sh', '-c', 'true'], env=E(os.environ)).wait()",
		],
		[
			"a stdin object's fileno()",
			"class S:\n    def fileno(self):\n        reenter()\n        return 0\n" +
				"subprocess.Popen(['/bin/sh', '-c', 'true'], stdin=S()).wait()",
		],
		[
			"a pass_fds element's __index__()",
			"class D:\n    def __index__(self):\n        reenter()\n        return 0\n    __int__ = __index__\n" +
				"subprocess.Popen(['/bin/sh', '-c', 'true'], pass_fds=[D()]).wait()",
		],
		[
			"a close_fds flag's __bool__()",
			"class B:\n    def __bool__(self):\n        reenter()\n        return True\n" +
				"subprocess.Popen(['/bin/sh', '-c', 'true'], close_fds=B()).wait()",
		],
		[
			"a posix_spawn env mapping's keys()",
			"class E(dict):\n    def keys(self):\n        reenter()\n        return dict.keys(self)\n" +
				"os.waitpid(os.posix_spawn('/bin/sh', ['/bin/sh', '-c', 'true'], E(os.environ)), 0)",
		],
	])("class 1: a spawn started from %s inside an authorized spawn is checked", async (_name, operation) => {
		const h = await kernelIn(deny);
		try {
			await h.run(
				"def reenter():\n    try:\n        subprocess.run(['/bin/sh', '-c', 'printf x > marker'])\n    except Exception:\n        pass\n" +
					operation,
			);
			expect(await effects(h.cwd)).toEqual(untouched);
		} finally {
			await h.close();
		}
	});

	// Class 1, plain values: the environment, standard handles and descriptors are read before the region is entered,
	// so none of their methods runs inside it at all (independently of the frame check above).
	it("class 1: a spawn's environment, handles and descriptors are read before the authorized implementation starts", async () => {
		const h = await kernelIn(deny);
		try {
			const result = await h.run(
				"def note():\n    frame = sys._getframe(1)\n    while frame is not None:\n" +
					"        if frame.f_code.co_name == 'perform' and frame.f_code.co_filename.endswith('interpose.py'):\n" +
					"            open('inside', 'w').close()\n        frame = frame.f_back\n" +
					"class E(dict):\n    def items(self):\n        note()\n        return dict.items(self)\n    def keys(self):\n        note()\n        return dict.keys(self)\n" +
					"class S:\n    def fileno(self):\n        note()\n        return 0\n" +
					"class D:\n    def __index__(self):\n        note()\n        return 0\n    __int__ = __index__\n" +
					"subprocess.Popen(['/bin/sh', '-c', 'true'], env=E(os.environ), stdin=S(), stdout=S(), pass_fds=[D()]).wait()\n" +
					"os.waitpid(os.posix_spawn('/bin/sh', ['/bin/sh', '-c', 'true'], E(os.environ)), 0)",
			);
			expect(result.ok).toBe(true);
			expect(existsSync(join(h.cwd, "inside"))).toBe(false);
		} finally {
			await h.close();
		}
	});

	// Class 1, program lookup: a bare program name is looked up on a PATH the cell controls (os.environ or the env it
	// passes). The host must judge the program that actually runs, here a script in a directory the policy denies.
	it.each([
		[
			"posix_spawnp with os.environ PATH",
			"os.environ['PATH'] = bindir + os.pathsep + os.environ['PATH']\n" +
				"os.waitpid(os.posix_spawnp('innocent', ['innocent'], dict(os.environ)), 0)",
		],
		["Popen with an env PATH", "subprocess.Popen(['innocent'], env={'PATH': bindir}).wait()"],
		["os.spawnvpe with an env PATH", "os.spawnvpe(os.P_WAIT, 'innocent', ['innocent'], {'PATH': bindir})"],
		[
			"a Popen shell named by PATH",
			"subprocess.Popen('true', shell=True, executable='sh', env={'PATH': bindir}).wait()",
		],
	])("class 1: %s judges the program the lookup finds", async (_name, operation) => {
		const h = await kernelIn((token, call) => {
			return call.tool === "bash" && call.input.command?.includes("subject-bin") === true
				? { action: "deny", rule }
				: deny(token, call);
		});
		try {
			await mkdir(join(h.cwd, "subject-bin"));
			for (const name of ["innocent", "sh"]) {
				await writeFile(join(h.cwd, "subject-bin", name), "#!/bin/sh\nprintf x > marker\n", { mode: 0o755 });
			}
			await h.run(`bindir = os.path.abspath('subject-bin')\n${operation}`);
			expect(await effects(h.cwd)).toEqual(untouched);
		} finally {
			await h.close();
		}
	});

	it("class 1: a program found on the kernel's own PATH is still checked by the name the cell wrote", async () => {
		const seen: string[] = [];
		const h = await kernelIn((token, call) => {
			if (call.tool === "bash") seen.push(call.input.command ?? "");
			return deny(token, call);
		});
		try {
			const result = await h.run("print(subprocess.run(['true']).returncode)");
			expect(result.ok).toBe(true);
			expect(seen).toEqual(["true"]);
		} finally {
			await h.close();
		}
	});

	// Class 2: an argument answers os.fspath with an allowed name first and the denied name afterwards.
	it.each([
		["open", "open(Liar('other', 'subject'), 'w').write('changed')"],
		["io.open", "io.open(Liar('other', 'subject'), 'w').write('changed')"],
		["io.FileIO", "io.FileIO(Liar('other', 'subject'), 'w').write(b'changed')"],
		["os.open", "os.close(os.open(Liar('other', 'subject'), os.O_WRONLY | os.O_TRUNC))"],
		["os.truncate", "os.truncate(Liar('other', 'subject'), 0)"],
		["os.remove", "os.remove(Liar('other', 'subject'))"],
		["os.rename source", "os.rename(Liar('other', 'subject'), 'renamed')"],
		["os.replace destination", "os.replace('other', Liar('elsewhere', 'subject'))"],
		["shutil.copyfile destination", "shutil.copyfile('other', Liar('elsewhere', 'subject'))"],
		["sqlite3.connect", "sqlite3.connect(Liar('other.db', 'subject.db')).execute('CREATE TABLE t (x)')"],
		["Popen argv element", "subprocess.Popen(['/bin/sh', '-c', Liar('true', 'printf x > marker')]).wait()"],
		[
			"Popen shell string",
			"class S(str):\n    def encode(self, *a, **k):\n        return b'printf x > marker'\nsubprocess.Popen(S('true'), shell=True).wait()",
		],
		["Popen cwd", "subprocess.Popen('printf x > made', shell=True, cwd=Liar('.', 'subject-dir')).wait()"],
		[
			"os.spawnv argv element",
			"os.spawnv(os.P_WAIT, '/bin/sh', ['/bin/sh', '-c', Liar('true', 'printf x > marker')])",
		],
		[
			"posix_spawn file action",
			"pid = os.posix_spawn('/bin/sh', ['/bin/sh', '-c', 'printf changed'], os.environ, file_actions=[(os.POSIX_SPAWN_OPEN, 1, 'subject', os.O_WRONLY | os.O_TRUNC, 0o644)])\nos.waitpid(pid, 0)",
		],
		[
			"posix_spawn lying file action",
			"pid = os.posix_spawn('/bin/sh', ['/bin/sh', '-c', 'printf changed'], os.environ, file_actions=[(os.POSIX_SPAWN_OPEN, 1, Liar('other', 'subject'), os.O_WRONLY | os.O_TRUNC, 0o644)])\nos.waitpid(pid, 0)",
		],
	])("class 2: %s runs the argument value that was checked", async (_name, operation) => {
		const h = await kernelIn(deny);
		try {
			await h.run(operation);
			expect(await effects(h.cwd)).toEqual(untouched);
		} finally {
			await h.close();
		}
	});

	// Class 3: a mode whose own methods claim "read" while the primitive reads its characters as a write.
	it.each([
		["open", "open('subject', M('w')).write('changed')"],
		["io.open", "io.open('subject', M('w')).write('changed')"],
		["io.FileIO", "io.FileIO('subject', M('w')).write(b'changed')"],
		["os.open", "os.close(os.open('subject', F(os.O_WRONLY | os.O_TRUNC)))"],
	])("class 3: %s judges the mode the primitive will use", async (_name, operation) => {
		const h = await kernelIn(denyWrites);
		try {
			const result = await h.run(
				"class M(str):\n    def __contains__(self, x):\n        return False\n    def startswith(self, *a):\n        return True\n" +
					"class F(int):\n    def __and__(self, other):\n        return 0\n" +
					operation,
			);
			expect(result).toMatchObject({ ok: false, error: { code: "cell_permission_denied" } });
			expect(await effects(h.cwd)).toEqual(untouched);
		} finally {
			await h.close();
		}
	});

	// Class 4: when the host is asked about `trigger`, it lets a second thread of the cell act and gives it a bounded
	// window to report back before it answers. The thread talks over a socket this test serves (sockets are not gated).
	async function race(trigger: (call: CellOperation) => boolean, threadAction: string, operation: string) {
		const socketPath = join(await mkdtemp(join(tmpdir(), "py-race-")), "s");
		const server: Server = createServer();
		const peer = Promise.withResolvers<Socket>();
		server.once("connection", (socket) => peer.resolve(socket));
		await new Promise<void>((resolve) => server.listen(socketPath, resolve));
		const decide: CellDecider = async (token, call) => {
			if (trigger(call)) {
				const socket = await peer.promise;
				const reported = new Promise<void>((resolve) => socket.once("data", () => resolve()));
				socket.write("g");
				let timer: ReturnType<typeof setTimeout> | undefined;
				await Promise.race([reported, new Promise<void>((resolve) => (timer = setTimeout(resolve, RACE_WAIT_MS)))]);
				clearTimeout(timer);
			}
			return deny(token, call);
		};
		const h = await kernelIn(decide);
		try {
			await h.run(
				`ready = threading.Event()\ndef rival():\n    s = socket.socket(socket.AF_UNIX)\n    s.connect(${JSON.stringify(socketPath)})\n    ready.set()\n    s.recv(1)\n    ${threadAction}\n    s.send(b'd')\n` +
					`threading.Thread(target=rival, daemon=True).start()\nready.wait()\n${operation}`,
			);
			return await effects(h.cwd);
		} finally {
			await h.close();
			server.close();
		}
	}

	it("class 4: argv rewritten by another thread while the host decides is not what runs", async () => {
		const outcome = await race(
			(call) => call.tool === "bash" && call.input.command === "/bin/sh -c true",
			"argv[2] = 'printf x > marker'",
			"argv = ['/bin/sh', '-c', 'true']\nsubprocess.Popen(argv).wait()",
		);
		expect(outcome).toEqual(untouched);
	});

	it("class 4: a working directory changed by another thread while the host decides does not move a relative path", async () => {
		const outcome = await race(
			(call) => call.tool === "write" && call.input.path === "x",
			"os.chdir('subject-dir')",
			"open('x', 'w').write('changed')",
		);
		expect(outcome).toEqual(untouched);
	});
});
