import type { ExtensionContext } from "@code-yeongyu/senpi";
import type { startBridgeServer } from "../bridge/http-server.ts";
import type { EvalSchemaToolInfo } from "../bridges/schema-bridge.ts";
import type { CompletionRequest, CompletionResult } from "../completion/handler.ts";
import type { CodemodeSettings } from "../config/settings.ts";
import type { PackagesInstallEnvironments } from "../environments/packages-install.ts";
import type { HandleRegistry } from "../handles/handle-registry.ts";
import type { InterpreterAvailability, InterpreterDetected, InterpreterDetector } from "../interpreters/detect.ts";
import type { InheritedEnvironment, SessionEnvironment } from "../kernels/session-env.ts";
import type { EvalKernelManager, EvalLanguage, ExecuteTool } from "../tool/types.ts";

export interface CodemodeSessionManager extends EvalKernelManager {
	dispose(): Promise<void>;
	complete(request: CompletionRequest, ctx: ExtensionContext): Promise<CompletionResult>;
	setContext?(ctx: ExtensionContext): void;
	bridgeEndpoint?(): BridgeEndpoint | undefined;
	ensureBridgeEndpoint?(): Promise<BridgeEndpoint>;
}

export interface BridgeEndpoint {
	readonly port: number;
	readonly token: string;
}

export interface EvalExecutionTracker {
	assertEvalExecutionAllowed(): void;
	trackEvalExecution<Result>(execution: Promise<Result>, controller: AbortController): Promise<Result>;
}

export interface CreateCodemodeSessionManagerOptions {
	readonly sessionId: string;
	/** The agent session that owns these kernels, as the process kernel registry lists them; defaults to `sessionId`. */
	readonly ownerSessionId?: string;
	readonly cwd: string;
	readonly settings: CodemodeSettings;
	readonly availability: InterpreterAvailability;
	readonly detector?: InterpreterDetector;
	readonly onInterpreterResolved?: (language: Exclude<EvalLanguage, "js">, detected: InterpreterDetected) => void;
	readonly startBridge?: typeof startBridgeServer;
	/** Session-scoped roots exposed to kernel helpers such as local://. */
	readonly localRoots?: Readonly<Record<string, string>>;
	/** Session-adjacent directory used for persisted eval artifacts. */
	readonly artifactsDir?: string;
	/** Per-session PI_* values exposed to every kernel and the children it spawns. */
	readonly sessionEnv?: SessionEnvironment;
	/** The host environment kernel children inherit, without the RPC host's supervisor hand-off (senpi#5635); defaults to process.env. */
	readonly inheritedEnv?: InheritedEnvironment;
	/** The kill guard is on (`terminal.killGuard` in user settings): kernels judge signals before they leave a cell. */
	readonly killGuard?: boolean;
	readonly executeTool: ExecuteTool;
	readonly listTools?: () => readonly EvalSchemaToolInfo[];
	readonly complete: (request: CompletionRequest, ctx: ExtensionContext) => Promise<CompletionResult>;
	/** The session generation's handle registry; subprocess kernels reach `wait()`/`handle()` through the bridge. */
	readonly handles?: HandleRegistry;
	/** The Python environment `packages.install("pip", ...)` reaches from a Python cell over the bridge. */
	readonly environments?: PackagesInstallEnvironments;
}
