import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { vitestMaxWorkers } from "../../scripts/heavy-run-workers.mjs";

export default defineConfig({
	test: {
		globals: true,
		environment: "node",
		maxWorkers: vitestMaxWorkers(),
		reporters: process.env.GITHUB_ACTIONS ? ["dot", "github-actions"] : ["dot"],
	},
	resolve: {
		conditions: ["source"],
		alias: {
			"@earendil-works/pi-protocol": fileURLToPath(new URL("../protocol/src/index.ts", import.meta.url)),
		},
	},
	ssr: { resolve: { conditions: ["source"] } },
});
