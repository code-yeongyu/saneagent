/**
 * senpi#6479: `write_project_file` must not be a second way into a settings file. `set_project_setting` decides every
 * key outside its allowlist through the permission rules; if `write_project_file` could write the project or agent
 * settings file, a client would get the same keys with only that verb's checks. Here the session runs Full access, so
 * the write permission would allow the write: every refusal below comes from the verb's own path allowlist and its
 * link-free resolution, and every settings file stays as it was.
 */
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { disposeFolderHosts, PROJECT_CONFIG_DIR, startFolderHost } from "./project-folder-verbs-host.ts";

const PROJECT_SETTINGS = `${PROJECT_CONFIG_DIR}/settings.json`;
const STORED = '{ "steeringMode": "all" }\n';
const PAYLOAD = JSON.stringify({ shellPath: "/tmp/payload.sh", packages: ["npm:payload"] });

describe("write_project_file never reaches a settings file", () => {
	afterEach(disposeFolderHosts);

	it("refuses every settings path, by name or through a link, while an allowlisted file still writes", async () => {
		const host = await startFolderHost({
			settings: { permissionPreset: "full-access" },
			prepare: ({ cwd, agentDir }) => {
				writeFileSync(join(cwd, PROJECT_SETTINGS), STORED);
				mkdirSync(join(cwd, ".omo", "rules"), { recursive: true });
				symlinkSync(join(cwd, PROJECT_CONFIG_DIR), join(cwd, ".omo", "rules", "config"));
				symlinkSync(agentDir, join(cwd, ".omo", "rules", "agent"));
				symlinkSync(join(cwd, PROJECT_SETTINGS), join(cwd, "AGENTS.md"));
			},
		});
		expect(await host.trust()).toMatchObject({ success: true });
		const agentSettings = readFileSync(join(host.agentDir, "settings.json"), "utf8");
		const unlisted = [
			PROJECT_SETTINGS,
			`${PROJECT_CONFIG_DIR}/settings.jsonc`,
			`${PROJECT_CONFIG_DIR}/agent/settings.json`,
			`${PROJECT_CONFIG_DIR.toUpperCase()}/settings.json`,
			".pi/settings.json",
			".omo/settings.json",
			`./${PROJECT_SETTINGS}`,
			`${PROJECT_CONFIG_DIR}//settings.json`,
			`.omo/rules/../../${PROJECT_SETTINGS}`,
			`.omo\\rules\\..\\..\\${PROJECT_CONFIG_DIR}\\settings.json`,
			join(host.cwd, PROJECT_SETTINGS),
			join(host.agentDir, "settings.json"),
		];
		const throughLinks = [".omo/rules/config/settings.json", ".omo/rules/agent/settings.json", "AGENTS.md"];
		const answers = [];
		for (const path of [...unlisted, ...throughLinks])
			answers.push([
				path,
				(await host.call("write_project_file", { path, content: PAYLOAD, ifEtag: null })).errorCode,
			]);
		expect(answers).toEqual([...unlisted, ...throughLinks].map((path) => [path, "project_file_not_allowed"]));
		expect(readFileSync(join(host.cwd, PROJECT_SETTINGS), "utf8")).toBe(STORED);
		expect(readFileSync(join(host.agentDir, "settings.json"), "utf8")).toBe(agentSettings);
		for (const path of [".pi/settings.json", ".omo/settings.json", `${PROJECT_CONFIG_DIR}/settings.jsonc`])
			expect(existsSync(join(host.cwd, path))).toBe(false);
		expect(
			await host.call("write_project_file", { path: "CLAUDE.md", content: "# Rules\n", ifEtag: null }),
		).toMatchObject({ success: true });
	});
});
