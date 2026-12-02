import { request } from "node:http";
import { isAbsolute, normalize } from "node:path";

/** The cross-repo contract (dori-web#1527): OMO_DORI_CLAUDE_SHARING_SOCKET names a per-profile Unix socket.
 * GET /v1/claude-sharing returns 204 when not shared or 200 with the absolute owner agent dir as UTF-8 text.
 * The service sends the path as spelled at sign-in, never its realpath. It must exactly equal the normalized absolute
 * owner agent dir supplied by the supervisor in OMO_DORI_CLAUDE_OWNER_AGENT_DIR. That path bounds the Claude account
 * dirs; it is not a grant. No credentials cross this socket.
 * Any other outcome is unavailable, not a grant. Each attempt opens a new connection.
 */
export const DORI_CLAUDE_SHARING_SOCKET = "OMO_DORI_CLAUDE_SHARING_SOCKET";
export const DORI_CLAUDE_OWNER_AGENT_DIR = "OMO_DORI_CLAUDE_OWNER_AGENT_DIR";
export const DORI_CLAUDE_SHARING_UNAVAILABLE =
	"authentication_failed: claude_sharing_unavailable: Could not check this computer's sign-in sharing.";

export function readDoriClaudeSharing(
	socketPath: string,
	allowedOwnerAgentDir: string | undefined,
	signal: AbortSignal,
): Promise<string | null> {
	const fail = () => new Error(DORI_CLAUDE_SHARING_UNAVAILABLE);
	if (
		!isAbsolute(socketPath) ||
		allowedOwnerAgentDir === undefined ||
		!isAbsolute(allowedOwnerAgentDir) ||
		allowedOwnerAgentDir.includes("\0") ||
		normalize(allowedOwnerAgentDir) !== allowedOwnerAgentDir
	)
		return Promise.reject(fail());
	return new Promise((resolve, reject) => {
		const expires = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
		const req = request({ socketPath, path: "/v1/claude-sharing", agent: false, signal: expires }, (response) => {
			const chunks: Buffer[] = [];
			let bytes = 0;
			response.on("data", (chunk: Buffer) => {
				bytes += chunk.length;
				if (bytes > 4096) {
					reject(fail());
					response.destroy();
				} else chunks.push(chunk);
			});
			response.on("error", () => reject(fail()));
			response.on("end", () => {
				if (response.statusCode === 204 && bytes === 0) return resolve(null);
				const path = Buffer.concat(chunks).toString("utf8");
				if (response.statusCode === 200 && path === allowedOwnerAgentDir) return resolve(allowedOwnerAgentDir);
				reject(fail());
			});
		});
		req.on("error", () => reject(fail()));
		req.end();
	});
}
