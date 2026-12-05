import type { FilesystemPolicyChecker } from "../../extensions/types.ts";
import { canonicalizeFilesystemPath } from "../filesystem-policy.ts";
import type { ToolMachine } from "../machine.ts";
import { resolveToCwd } from "../path-utils.ts";

/**
 * Path probe through the shared operation layer; the search engine itself stays in this tool. The probe ignores
 * abort, as the plain stat it replaces did: the engine observes the signal.
 */
async function pathStat(machine: ToolMachine, path: string) {
	try {
		const info = await machine.ops.files.stat({ path }, machine.context(undefined));
		return { isFile: () => info.type === "file" };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export interface GrepRoots {
	paths: string[];
	missingPaths: string[];
	excludesEntry: ((canonicalPath: string, toolName: string) => boolean) | undefined;
	lineStart: number | undefined;
	lineEnd: number | undefined;
	singleFile: boolean;
}

/** Resolves requested paths and `<file>:L1-L2` selectors, applying the filesystem policy before any search. */
export async function resolveGrepRoots(
	machine: ToolMachine,
	requested: string[],
	workingCwd: string,
	filesystemPolicy: FilesystemPolicyChecker | undefined,
): Promise<GrepRoots> {
	const paths: string[] = [];
	const missingPaths: string[] = [];
	let excludesEntry: ((canonicalPath: string, toolName: string) => boolean) | undefined;
	let lineStart: number | undefined;
	let lineEnd: number | undefined;
	let singleFile = false;
	for (const raw of requested) {
		let path = resolveToCwd(raw, workingCwd);
		let info = await pathStat(machine, path);
		if (!info) {
			const selector = /^(.*):L(\d+)-L?(\d+)$/.exec(path);
			if (selector) {
				const prefix = await pathStat(machine, selector[1]);
				if (prefix?.isFile()) {
					if (requested.length !== 1 || +selector[2] < 1 || +selector[3] < +selector[2])
						throw new Error("Invalid line selector");
					path = selector[1];
					info = prefix;
					lineStart = +selector[2];
					lineEnd = +selector[3];
				}
			}
		}
		const canonicalPath = await canonicalizeFilesystemPath(path);
		if (filesystemPolicy) {
			const decision = await filesystemPolicy({
				operation: "enumerate",
				canonicalPath,
				toolName: "grep",
			});
			if (!decision.allow) throw new Error(decision.reason);
			excludesEntry ??= filesystemPolicy.entryExclusionBelow?.(canonicalPath, "grep");
		}
		if (!info) {
			missingPaths.push(path);
			continue;
		}
		paths.push(path);
		singleFile = info.isFile();
	}
	if (!paths.length) throw new Error(`Path not found: ${missingPaths.join(", ")}`);
	singleFile = paths.length === 1 && singleFile;
	return { paths, missingPaths, excludesEntry, lineStart, lineEnd, singleFile };
}
