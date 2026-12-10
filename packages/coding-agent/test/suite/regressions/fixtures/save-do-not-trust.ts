// Saves "Do not trust" for a folder the documented way (through the trust store), from a process of its own: what
// another session or the CLI does. Usage: save-do-not-trust.ts <agentDir> <folder>
import { ProjectTrustStore } from "../../../../src/core/trust-manager.ts";

const [agentDir, folder] = process.argv.slice(2);
if (agentDir === undefined || folder === undefined) throw new Error("usage: save-do-not-trust.ts <agentDir> <folder>");
await new ProjectTrustStore(agentDir).set(folder, false);
