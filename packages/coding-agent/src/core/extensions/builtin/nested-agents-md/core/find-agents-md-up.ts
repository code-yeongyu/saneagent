import { constants, promises as fsPromises } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { type InstructionScope, instructionWalkStep } from "../../../../instruction-scope.ts";
import { DEFAULT_FILE_NAMES } from "./types.ts";

export interface FindAgentsMdUpInput {
	startDir: string;
	rootDir: string;
	fileNames?: readonly string[];
	/** omo#15455: never read a directory the scope stops before; `stopAt` is the last directory read. */
	scope?: InstructionScope;
}

export async function findAgentsMdUp(input: FindAgentsMdUpInput): Promise<string[]> {
	const fileNames = input.fileNames ?? DEFAULT_FILE_NAMES;
	const collected: string[] = [];
	let current = input.startDir;
	const walkStep = input.scope === undefined ? undefined : instructionWalkStep(input.scope);

	while (true) {
		const isRoot = current === input.rootDir;
		const step = walkStep?.(current) ?? "continue";
		if (step === "stop") break;
		if (!isRoot) {
			for (const name of fileNames) {
				const candidate = join(current, name);
				const exists = await fileExists(candidate);
				if (exists) {
					collected.push(candidate);
					break;
				}
			}
		}
		if (isRoot || step === "last") break;
		const parent = dirname(current);
		if (parent === current) break;
		if (!isWithinRoot(input.rootDir, parent)) break;
		current = parent;
	}

	return collected.reverse();
}

function isWithinRoot(rootDir: string, candidate: string): boolean {
	const relativePath = relative(rootDir, candidate);
	return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

async function fileExists(path: string): Promise<boolean> {
	try {
		await fsPromises.access(path, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}
