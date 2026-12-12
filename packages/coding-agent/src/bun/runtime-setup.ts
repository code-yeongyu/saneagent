import { APP_COMMAND } from "../config.ts";
import { registerBunRuntimeModules } from "./runtime-modules.ts";

process.title = APP_COMMAND;
process.emitWarning = (() => {}) as typeof process.emitWarning;
registerBunRuntimeModules();
