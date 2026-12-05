import type { JavaScriptKernelOptions } from "./kernel-contract.ts";

export type UnenforceableKernel = "bun" | "process";

const REASONS: Readonly<Record<UnenforceableKernel, string>> = {
	bun: "a Bun-runtime JavaScript kernel cannot guard Bun.fetch, Bun.plugin or Bun.WebView (senpi#8174); run senpi on Node to use permission rules with eval",
	process:
		'a process-isolated JavaScript kernel runs no permission checks; use the worker kernel (isolation.js: "worker")',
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
	if (options.isolation === "process") throw new JavaScriptEnforcementRuntimeError("process");
	if (hostRuntime === "bun") throw new JavaScriptEnforcementRuntimeError("bun");
}
