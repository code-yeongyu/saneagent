/**
 * Host shutdown reason contract (senpi#7806): why the supervisor in this process ended its generation, read by an
 * embedder's `exit` hook (oh-my-openagent's host exit record).
 */
/** @public package entry `@code-yeongyu/senpi/host-shutdown-reason`, read by an embedder (oh-my-openagent) */
export { hostShutdownReason } from "../modes/rpc/host-shutdown-reason.ts";
/** @public package entry `@code-yeongyu/senpi/host-shutdown-reason`, read by an embedder (oh-my-openagent) */
export type { HostShutdownKind, HostShutdownReason } from "../modes/rpc/host-shutdown-reason.ts";
