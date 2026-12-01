import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ConnectError } from "../errors.ts";
import {
	type MaterializeMcpTransportOptions,
	type McpMaterializedTransport,
	materializeMcpTransport,
} from "../transport-sdk.ts";
import { type EraOutcome, probeHttpEra } from "./era.ts";
import { modernCredentialSnapshot, modernHttpFetch } from "./http-fetch.ts";
import { createMcpRequestClient, mcpClientInfo } from "./client.ts";
import { type McpEraSelection, selectEraMode, trackLegacyInitialize } from "./era-memory.ts";
import type { ModernProtocolState } from "./request.ts";
import { ModernSdkBridge } from "./sdk-bridge.ts";
import { probeStdioTransport } from "./stdio-probe.ts";
import { ModernHttpTransport } from "./transport.ts";
import { MODERN_PROTOCOL_VERSION } from "./wire.ts";

export async function materializeNegotiatedTransport(
	options: MaterializeMcpTransportOptions,
	serverName: string,
	timeoutMs: number,
	signal: AbortSignal,
	era: McpEraSelection,
): Promise<McpMaterializedTransport> {
	signal.throwIfAborted();
	const { spec, logger } = options;
	const clientInfo = mcpClientInfo();
	const probeOptions = { clientInfo, clientCapabilities: {}, supportedVersions: [MODERN_PROTOCOL_VERSION] };
	const mode = selectEraMode(era);
	const remembers = era.protocol === "auto";
	// A modern connect that cannot complete discovery fails; a remembered modern era is dropped so the next connect probes.
	const modernRequired = (reason: string, cause?: unknown): ConnectError => {
		if (remembers) era.memory.forget();
		const setting =
			era.protocol === "2026-07-28"
				? 'protocol "2026-07-28" requires the 2026-07-28 revision'
				: "the server stopped speaking the modern revision it used before";
		return new ConnectError(`MCP server ${serverName}: ${setting}; ${reason}`, {
			phase: "connect",
			serverName,
			cause,
		});
	};
	const protocol: ModernProtocolState = {};
	let outcome: EraOutcome = { kind: "legacy-fallback" };
	if (spec.kind === "http" && mode !== "legacy") {
		const fetch = modernHttpFetch(spec, signal);
		const timeout = AbortSignal.timeout(timeoutMs);
		outcome = await probeHttpEra(spec.url, (url, init) => fetch(url, { ...init, signal: timeout }), probeOptions);
		signal.throwIfAborted();
		timeout.throwIfAborted();
		if (outcome.kind === "modern-OK" || outcome.kind === "modern-version-retry") {
			if (!outcome.discovery) {
				throw new ConnectError(`MCP server ${serverName} modern discovery failed: ${outcome.error?.message}`, {
					phase: "connect",
					serverName,
				});
			}
			protocol.version = outcome.version;
			protocol.http = true;
			if (remembers) era.memory.remember({ kind: "modern", version: outcome.version });
			const client = await createMcpRequestClient({
				protocol,
				clientInfo,
				uiProvider: options.elicitationUiProvider,
				readCredential: () => modernCredentialSnapshot(spec.authProvider?.tokens()),
				elicitationEnabled: options.elicitationEnabled,
				serverLabel: options.serverName,
			});
			const transport = new ModernSdkBridge(
				new ModernHttpTransport({
					url: spec.url,
					fetch: modernHttpFetch(spec, signal),
					clientInfo,
					clientCapabilities: {},
					protocolVersion: outcome.version,
					logger,
					logLevel: outcome.discovery.capabilities.logging === undefined ? undefined : options.logLevel,
				}),
				outcome.discovery,
				outcome.version,
			);
			const version = outcome.version;
			logVersion(transport, () => version);
			return {
				client,
				transport,
				readPid: () => null,
				close: async () => {
					await transport.close();
					await client.close();
				},
			};
		}
		if (outcome.kind === "indeterminate" && (outcome.era === "modern" || outcome.reason === "invalid-discovery")) {
			throw new ConnectError(`MCP server ${serverName}: ${outcome.reason}. ${outcome.action}`, {
				phase: "connect",
				serverName,
				cause: outcome.cause,
			});
		}
		if (mode === "modern") {
			throw modernRequired(
				outcome.kind === "indeterminate" ? outcome.reason : "discovery found a legacy server",
				outcome.kind === "indeterminate" ? outcome.cause : undefined,
			);
		}
	}
	// Unknown endpoints (including legacy session-required 404s and auth challenges) retain SDK diagnostics.
	if (spec.kind === "http") protocol.legacy = true;
	const legacy = await materializeMcpTransport(options, protocol, clientInfo);
	if (remembers && (spec.kind === "http" || mode === "legacy")) trackLegacyInitialize(legacy.transport, era.memory);
	// A modern stdio child is detected when the SDK starts it, before its local initialize answer sets the version.
	let stdioModernVersion: string | undefined;
	if (spec.kind === "stdio" && mode === "legacy") {
		protocol.legacy = true;
		protocol.resolveStdioDiagnostics?.(false);
	} else if (spec.kind === "stdio") {
		probeStdioTransport(
			legacy.transport,
			{ ...probeOptions, logLevel: options.logLevel },
			logger,
			timeoutMs,
			serverName,
			(version) => {
				stdioModernVersion = version;
				protocol.version = version;
				if (remembers) era.memory.remember({ kind: "modern", version });
				protocol.activateRequests?.();
				protocol.resolveStdioDiagnostics?.(true);
			},
			undefined,
			() => {
				protocol.legacy = true;
				if (remembers) era.memory.remember({ kind: "legacy" });
				protocol.resolveStdioDiagnostics?.(false);
			},
			mode === "modern" ? (reason) => modernRequired(reason) : undefined,
		);
	}
	logVersion(legacy.transport, () => stdioModernVersion);
	return legacy;

	function logVersion(transport: Transport, readModernVersion: () => string | undefined): void {
		const setVersion = transport.setProtocolVersion?.bind(transport);
		transport.setProtocolVersion = (sdkVersion) => {
			setVersion?.(sdkVersion);
			const modernVersion = readModernVersion();
			logger.info(
				`MCP server ${serverName} negotiated: era=${modernVersion ? "modern" : "legacy"} version=${modernVersion ?? sdkVersion}`,
			);
		};
	}
}
