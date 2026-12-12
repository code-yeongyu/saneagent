// senpi#3566 todo 4: the Job Object's limit flags and assignment proof, checked against a recorded kernel32.
import { describe, expect, it } from "vitest";
import {
	currentProcessInJob,
	EXTENDED_LIMIT_INFORMATION_BYTES,
	JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
	type Kernel32Job,
	LIMIT_FLAGS_OFFSET,
	WindowsJob,
	WindowsJobError,
} from "./windows-job.ts";

const utf16 = (bytes: Uint8Array | null) =>
	bytes === null ? null : String.fromCharCode(...new Uint16Array(bytes.buffer)).replace(/\0$/, "");

function recordedKernel(overrides: Partial<Kernel32Job> = {}) {
	const calls: string[] = [];
	let limits: Uint8Array | undefined;
	const kernel: Kernel32Job = {
		CreateJobObjectW: (_attributes, name) => {
			calls.push(name === null ? "CreateJobObjectW" : `CreateJobObjectW:${utf16(name)}`);
			return "job";
		},
		OpenJobObjectW: (access, inherit, name) => {
			calls.push(`OpenJobObjectW:${access}:${inherit}:${utf16(name)}`);
			return "opened";
		},
		WaitForSingleObject: (handle, ms) => {
			calls.push(`Wait:${String(handle)}:${ms}`);
			return 258;
		},
		SetInformationJobObject: (_job, infoClass, info, length) => {
			calls.push(`SetInformationJobObject:${infoClass}:${length}`);
			limits = info.slice();
			return 1;
		},
		QueryInformationJobObject: (_job, _cls, info) => {
			const view = new DataView(info.buffer);
			view.setUint32(0, 2, true);
			view.setUint32(4, 2, true);
			view.setBigUint64(8, 101n, true);
			view.setBigUint64(16, 202n, true);
			return 1;
		},
		OpenProcess: (_access, _inherit, pid) => {
			calls.push(`OpenProcess:${pid}`);
			return `proc${pid}`;
		},
		AssignProcessToJobObject: () => {
			calls.push("Assign");
			return 1;
		},
		IsProcessInJob: (_process, _job, result) => {
			calls.push("IsProcessInJob");
			new DataView(result.buffer).setInt32(0, 1, true);
			return 1;
		},
		TerminateJobObject: (_job, code) => {
			calls.push(`Terminate:${code}`);
			return 1;
		},
		CloseHandle: (handle) => {
			calls.push(`Close:${String(handle)}`);
			return 1;
		},
		GetLastError: () => 5,
		GetCurrentProcess: () => "self",
		...overrides,
	};
	return { kernel, calls, limits: () => limits };
}

describe("WindowsJob", () => {
	// senpi#4230: SILENT_BREAKAWAY_OK lets a daemon a CLI starts itself (plain CreateProcess) leave the job; only the
	// processes senpi assigns stay members and die with it.
	it("creates the job with KILL_ON_JOB_CLOSE, BREAKAWAY_OK and SILENT_BREAKAWAY_OK in the extended limits", () => {
		const { kernel, calls, limits } = recordedKernel();
		WindowsJob.create(kernel);
		expect(calls).toEqual([
			"CreateJobObjectW",
			`SetInformationJobObject:${JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS}:${EXTENDED_LIMIT_INFORMATION_BYTES}`,
		]);
		const info = limits();
		expect(info?.byteLength).toBe(144);
		expect(new DataView((info ?? new Uint8Array(144)).buffer).getUint32(LIMIT_FLAGS_OFFSET, true)).toBe(0x3800);
	});

	it("assigns a pid, proves it with IsProcessInJob, and closes the process handle", () => {
		const { kernel, calls } = recordedKernel();
		expect(WindowsJob.create(kernel).assign(42)).toBe("assigned");
		expect(calls.slice(2)).toEqual(["OpenProcess:42", "Assign", "IsProcessInJob", "Close:proc42"]);
	});

	it("fails the assignment when IsProcessInJob reports a live process outside the job", () => {
		const { kernel, calls } = recordedKernel({ IsProcessInJob: () => 1 });
		expect(() => WindowsJob.create(kernel).assign(42)).toThrow(WindowsJobError);
		expect(calls.slice(-2)).toEqual(["Wait:proc42:0", "Close:proc42"]);
	});

	// senpi#8555 review: only a confirmed exit is tolerated; a live or unknown process that cannot be assigned throws.
	it("reports a process that is gone or has exited as exited, never as assigned", () => {
		const gone = recordedKernel({ OpenProcess: () => null, GetLastError: () => 87 });
		expect(WindowsJob.create(gone.kernel).assign(42)).toBe("exited");
		const exited = recordedKernel({ AssignProcessToJobObject: () => 0, WaitForSingleObject: () => 0 });
		expect(WindowsJob.create(exited.kernel).assign(42)).toBe("exited");
		expect(exited.calls.at(-1)).toBe("Close:proc42");
	});

	it("throws when a process it cannot open is not proven gone", () => {
		const { kernel } = recordedKernel({ OpenProcess: () => null, GetLastError: () => 5 });
		expect(() => WindowsJob.create(kernel).assign(42)).toThrow(/OpenProcess failed \(win32 error 5\)/);
	});

	it("throws when AssignProcessToJobObject refuses a process that is still running", () => {
		const { kernel } = recordedKernel({ AssignProcessToJobObject: () => 0 });
		expect(() => WindowsJob.create(kernel).assign(42)).toThrow(/AssignProcessToJobObject failed/);
	});

	// The launch shim reaches the generation's job by name to assign a synchronous command before it runs.
	it("creates a named job, refuses a name that already exists, and opens one by name for assignment", () => {
		const named = recordedKernel();
		WindowsJob.create(named.kernel, "Local\\senpi-x");
		expect(named.calls[0]).toBe("CreateJobObjectW:Local\\senpi-x");
		const taken = recordedKernel({ GetLastError: () => 183 });
		expect(() => WindowsJob.create(taken.kernel, "Local\\senpi-x")).toThrow(
			/CreateJobObjectW failed \(win32 error 183\)/,
		);
		expect(taken.calls.at(-1)).toBe("Close:job");
		const opened = recordedKernel();
		expect(WindowsJob.open(opened.kernel, "Local\\senpi-x").assign(7)).toBe("assigned");
		expect(opened.calls[0]).toBe("OpenJobObjectW:5:0:Local\\senpi-x");
		const missing = recordedKernel({ OpenJobObjectW: () => null, GetLastError: () => 2 });
		expect(() => WindowsJob.open(missing.kernel, "Local\\senpi-x")).toThrow(
			/OpenJobObjectW failed \(win32 error 2\)/,
		);
	});

	it("closes the job handle when the limits cannot be set", () => {
		const { kernel, calls } = recordedKernel({ SetInformationJobObject: () => 0 });
		expect(() => WindowsJob.create(kernel)).toThrow(/SetInformationJobObject failed \(win32 error 5\)/);
		expect(calls).toEqual(["CreateJobObjectW", "Close:job"]);
	});

	it("lists member pids, terminates, and closes once", () => {
		const { kernel, calls } = recordedKernel();
		const job = WindowsJob.create(kernel);
		expect(job.memberPids()).toEqual([101, 202]);
		job.terminate(9);
		job.close();
		job.close();
		job.terminate();
		expect(calls.slice(2)).toEqual(["Terminate:9", "Close:job"]);
	});

	it("reports whether this process is in a job, from IsProcessInJob on the current process", () => {
		const answer = (inside: boolean) =>
			recordedKernel({
				IsProcessInJob: (process, job, result) => {
					new DataView(result.buffer).setInt32(0, inside && process === "self" && job === null ? 1 : 0, true);
					return 1;
				},
			}).kernel;
		expect(currentProcessInJob(answer(true))).toBe(true);
		expect(currentProcessInJob(answer(false))).toBe(false);
	});
});
