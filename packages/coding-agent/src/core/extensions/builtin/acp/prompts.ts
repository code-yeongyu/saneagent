export const ACP_DESCRIPTION = `Delegate a self-contained task to an external coding agent that speaks the Agent Client Protocol (ACP) over stdio and return its answer.

Servers are declared in acp.json (global <agent-dir>/acp.json or trusted project .senpi/acp.json) as {"servers": {"<name>": {"command": [...], "env": {"KEY": "value"}, "permission": "auto-approve"|"reject", "mode": "...", "timeoutMs": 600000, "enabled": true}}}. Project declarations are honored only after the project is trusted, may reference only safe base variables (\${HOME}, \${PATH}, ...) in \${VAR} interpolation, and their spawned agent receives exactly the configured env. Each call spawns the agent, opens a fresh session, sends the prompt, and returns the agent's final message along with its token usage.

Use this tool when a task benefits from a whole second agent (its own model subscription, tools, and sandbox) rather than more turns in this session. The prompt must carry all needed context: the ACP session starts blank. Permission requests from the agent are answered by the server's configured policy, never forwarded to this session's user.

Example: acp(prompt="Find the flaky test in tests/ordering.spec.ts and report the failing assertion.", server="vibe")`;

export const ACP_PROMPT_SNIPPET =
	"- acp: delegate a self-contained task to an external ACP coding agent (own model, tools, sandbox) and read its answer";
