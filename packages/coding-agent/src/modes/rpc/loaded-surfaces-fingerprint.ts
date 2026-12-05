import type { AgentSession } from "../../core/agent-session.ts";
import { contentDigest } from "../../utils/content-digest.ts";
import type { RpcLoadedExtension, RpcLoadedMcpServer } from "./rpc-types.ts";

export function loadedSurfacesFingerprint(
	session: AgentSession,
	extensions: readonly RpcLoadedExtension[],
	mcpServers: readonly RpcLoadedMcpServer[],
): string {
	return contentDigest({
		skills: session.resourceLoader.getSkills().skills.map((skill) => ({
			name: skill.name,
			path: skill.filePath,
			sourceInfo: skill.sourceInfo,
			enabled: !skill.disableModelInvocation,
		})),
		extensions,
		mcpServers,
	});
}
