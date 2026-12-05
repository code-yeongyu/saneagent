/**
 * Host launch identity contracts (senpi#7691): the launch spec and profile, runtime build id and child launch a
 * compiled launcher must compute exactly as the engine does, or it starts a host the engine will not recognise.
 */
/** @public package entry `@code-yeongyu/senpi/host-launch`, read by an embedder (oh-my-openagent) */
export { DEFAULT_HOST_LAUNCH_SPEC, loadHostLaunchSpec } from "../modes/rpc/host-launch-spec.ts";
/** @public package entry `@code-yeongyu/senpi/host-launch`, read by an embedder (oh-my-openagent) */
export { hostLaunchProfile, socketHostLaunchProfile } from "../modes/rpc/protocol-identity.ts";
/** @public package entry `@code-yeongyu/senpi/host-launch`, read by an embedder (oh-my-openagent) */
export { computeRuntimeBuildId } from "../modes/rpc/runtime-build-id.ts";
/** @public package entry `@code-yeongyu/senpi/host-launch`, read by an embedder (oh-my-openagent) */
export { resolveHostChildLaunch } from "../modes/rpc/host-lifecycle-launch.ts";
