import type { JavaScriptKernelOptions } from "./kernel-contract.ts";

export type UnenforceableKernel = "bun" | "process";

const REASONS: Readonly<Record<UnenforceableKernel, string>> = {
	bun: "no JavaScript kernel on the Bun runtime can guard Bun.fetch, Bun.plugin or Bun.WebView, whatever its isolation (senpi#8174); run senpi on Node to use permission rules with eval",
	process:
		'a process-isolated JavaScript kernel runs no permission checks (senpi#6433); use a worker kernel on Node (isolation.js: "worker"). An engine that withholds engine-only environment names always runs kernels in their own process, so there permission rules cannot be used with eval yet',
};

/** An enforcing session asked for a JavaScript kernel that cannot enforce its rules (senpi#6574). */
export class JavaScriptEnforcementRuntimeError extends Error {
	readonly name = "JavaScriptEnforcementRuntimeError";
	readonly code = "enforcement_runtime_unsupported";
	readonly kernel: UnenforceableKernel;

	constructor(kernel: UnenforceableKernel) {
		super(`Permission rules cannot be enforced: ${REASONS[kernel]}.`);
		this.kernel = kernel;
	}
}

/**
 * Refuses to start a kernel that would run cells unchecked while the session enforces: enforcement runs only in a
 * worker or inline kernel on the Node runtime. A session with no active rules starts any kernel as before.
 */
export function assertEnforceableKernel(
	options: Pick<JavaScriptKernelOptions, "permissions" | "isolation">,
	hostRuntime: "bun" | "node" = process.versions.bun === undefined ? "node" : "bun",
): void {
	if (options.permissions?.state().active !== true) return;
	// The runtime first: on Bun no isolation enforces, and Bun defaults to process isolation on POSIX, so naming the
	// worker kernel there would send the user to a setting that fails again.
	if (hostRuntime === "bun") throw new JavaScriptEnforcementRuntimeError("bun");
	if (options.isolation === "process") throw new JavaScriptEnforcementRuntimeError("process");
}
