/**
 * The CLI runtime factory hands the session the trust store read that decided its trust. A folder with nothing gated
 * and a saved Trust is decided by that read alone (no prompt path rereads the store). A "Do not trust" another process
 * saves right after that read, before the session's first look at the store, withdraws the trust; were the factory's
 * read dropped, that first look would take the "Do not trust" as already saved and keep the trust.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { createAgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { projectTrustKey } from "../../../src/core/trust-store-write-log.ts";
import { createCliRuntimeFactory } from "../../../src/main.ts";
import { cleanUpAfterEach, emptyRepo } from "./project-trust-scope-support.ts";

cleanUpAfterEach();
afterEach(() => {
	vi.restoreAllMocks();
});

describe("the CLI runtime factory passes the decision's trust store read to the session", () => {
	it("a Do not trust saved by another process right after the decision's read withdraws a saved trust", async () => {
		const folder = emptyRepo();
		await new ProjectTrustStore(folder.agentDir).set(folder.cwd, true);
		const faux = fauxProvider({ api: "xclibasis", provider: "xclibasis" });
		const model = faux.getModel();
		const parsed = parseArgs([
			"--print",
			"--no-skills",
			"--no-context-files",
			"--provider",
			model.provider,
			"--model",
			model.id,
			"--api-key",
			"faux-key",
		]);
		const factory = createCliRuntimeFactory(
			{ parsed, cwd: folder.cwd, agentDir: folder.agentDir, appMode: "print" },
			{ extensionFactories: [(pi) => pi.registerProvider(faux.provider)] },
		);
		// The factory asks for the store's revision right after the read that decides the trust: another program writes
		// "Do not trust" for the folder at that moment.
		const revision = ProjectTrustStore.prototype.revision;
		const savedDoNotTrust = vi.spyOn(ProjectTrustStore.prototype, "revision").mockImplementationOnce(function (
			this: ProjectTrustStore,
		) {
			writeFileSync(join(folder.agentDir, "trust.json"), JSON.stringify({ [projectTrustKey(folder.cwd)]: false }));
			return revision.call(this);
		});
		const runtime = await createAgentSessionRuntime(factory, {
			cwd: folder.cwd,
			agentDir: folder.agentDir,
			sessionManager: SessionManager.inMemory(folder.cwd),
		});
		try {
			expect({
				saved: savedDoNotTrust.mock.calls.length > 0,
				trusted: await runtime.session.settingsManager.refreshProjectTrust(),
			}).toEqual({ saved: true, trusted: false });
		} finally {
			await runtime.dispose();
		}
	});
});
