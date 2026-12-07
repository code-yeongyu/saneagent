import type { KernelMemoryThresholds } from "../../bridge/memory-protocol.ts";
import type { BridgeConnectionConfig, KernelToHostMessage } from "../../bridge/protocol.ts";
import type { EvalKernelRunInput } from "../../tool/types.ts";
import type { InheritedEnvironment, SessionEnvironment } from "../session-env.ts";
import type { KernelLifecycle } from "../shared/kernel-death.ts";
import type { InvocationPermissions } from "../shared/invocation-authority.ts";
import type { AttestKernelSpawn } from "../shared/session-spawn-attestation.ts";
import type { CellDecider, RevocationFailedEvent } from "../js/kernel-contract.ts";
import type { PeerKernelToolsDescribe } from "./kernel-tools-host.ts";
import type { KernelSpawnProcess, KillProcessGroup } from "./process.ts";
import type { PythonStartupStage } from "./startup.ts";
import type { PythonTransportResult } from "./transport.ts";

export interface PythonKernelStartOptions extends KernelLifecycle {
	readonly interpreterPath: string;
	readonly sessionId: string;
	readonly cwd: string;
	readonly permissions?: InvocationPermissions & { readonly decide?: CellDecider };
	readonly onRevocationFailed?: (event: RevocationFailedEvent) => void;
	readonly connection: BridgeConnectionConfig;
	readonly env?: NodeJS.ProcessEnv;
	/** Per-session PI_* values merged into the interpreter environment at spawn. */
	readonly sessionEnv?: SessionEnvironment;
	/** Attests the interpreter process to the session it runs for (senpi#6972). */
	readonly attestSpawn?: AttestKernelSpawn;
	/** The host environment kernel children inherit, without the RPC host's supervisor hand-off (senpi#5635); defaults to process.env. */
	readonly inheritedEnv?: InheritedEnvironment;
	/** The kill guard (senpi#5349): the host's protected pids; absent = the guard is off for this kernel. */
	readonly killGuard?: { readonly protectedPids: readonly number[] };
	/** How long a starting interpreter may show no stage change, output or CPU use before startup fails. */
	readonly startupTimeoutMs?: number;
	/** Total startup backstop for an interpreter that stays busy but never becomes ready. */
	readonly startupCeilingMs?: number;
	/** How long a `retire-offer` waits for the interpreter to reply before timing out; defaults to 5 s. */
	readonly retireOfferTimeoutMs?: number;
	/** Reads the interpreter's CPU time; the default reads the process group (Unix) or the process (Windows). */
	readonly readCpuTime?: (pid: number | undefined) => bigint | undefined;
	/** Signals the interpreter's process group when it is retired; the default is `process.kill(-pid, signal)`. */
	readonly killProcessGroup?: KillProcessGroup;
	/** Observes bootstrap control events without mixing them into cell output callbacks. */
	readonly onStartupProgress?: (stage: PythonStartupStage) => void;
	readonly onMessage?: (message: KernelToHostMessage) => void;
	/**
	 * Starts the interpreter; the default is `defaultSpawn`. A custom spawner must keep its private-descriptor contract
	 * (senpi#2980): stdin on the null device and host frames on `PY_CONTROL_FD`, named in `SENPI_PY_CONTROL_FD`.
	 * Otherwise the kernel reads frames from stdin and every child a cell starts inherits the control pipe.
	 */
	readonly spawnProcess?: KernelSpawnProcess;
	/** Post-cell collection, notice, and ceiling thresholds sent on `init`; absent leaves memory unmanaged. */
	readonly memory?: KernelMemoryThresholds;
	/** The JavaScript kernel's describe, so a name defined in both languages is a describe-time collision. */
	readonly peerKernelToolsDescribe?: PeerKernelToolsDescribe;
}

export type PythonKernelRunOptions = EvalKernelRunInput;

export type ResultMessage = PythonTransportResult;

export interface PendingRun {
	readonly input: PythonKernelRunOptions;
	readonly resolve: (result: ResultMessage) => void;
	readonly reject: (error: unknown) => void;
	startedAt: number | null;
	timeoutTimer: NodeJS.Timeout | null;
	escalationTimer?: NodeJS.Timeout;
	interruptReason?: string;
	/** Set while an interrupt outcome is pending; resolved once the kernel knows whether state survived. */
	resolveStateRetained?: (retained: boolean) => void;
	hostAbort?: AbortController;
	hostDone?: Promise<ResultMessage>;
}
