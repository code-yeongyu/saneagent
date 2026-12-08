import { defineConfig } from "vitest/config";
import { vitestMaxWorkers } from "../../scripts/heavy-run-workers.mjs";

// Vitest's defaults, with a heavy-run budget (HEAVY_RUN_WORKERS) as the worker bound.
export default defineConfig({ test: { maxWorkers: vitestMaxWorkers() } });
