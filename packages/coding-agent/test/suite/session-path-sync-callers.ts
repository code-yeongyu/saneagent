import { relative, resolve } from "node:path";
import ts from "@typescript/typescript6";
import {
	callsIn,
	compareCodepoints,
	createProgram,
	enclosingSymbol,
	reachableNodes,
	type SessionPathAuditOptions,
	sessionPathRoots,
	targetsOf,
} from "./session-path-audit.ts";
import { classify, declarationsOf } from "./session-path-classify.ts";

/**
 * One way into synchronous work on the session path: the caller calls a function that runs a synchronous fs, crypto or
 * zlib call or a blocking primitive, itself or through anything it calls. The call-site audit keys a sync call by where
 * it is written, so a new caller of a function that already does sync work (a constructor that starts reading the trust
 * store through `getNearestEntry`, say) adds no finding there; it adds one of these.
 */
export interface SyncCallerEdge {
	/** Package-relative file (POSIX separators) and enclosing symbol of the function that reaches sync work. */
	readonly file: string;
	readonly symbol: string;
	/** Package-relative file and enclosing symbol of the call into it. */
	readonly callerFile: string;
	readonly callerSymbol: string;
	/** Call sites from the caller into the callee. */
	readonly count: number;
}

export function syncCallerKey(edge: Pick<SyncCallerEdge, "file" | "symbol" | "callerFile" | "callerSymbol">): string {
	return `${edge.file} ${edge.symbol} <- ${edge.callerFile} ${edge.callerSymbol}`;
}

interface Call {
	readonly from: ts.Node;
	readonly to: ts.Node;
	readonly site: ts.CallExpression | ts.NewExpression;
}

/** Every call between functions on the session path, and the functions whose own body does sync work. */
function callGraph(packageRoot: string, roots: readonly string[]): { calls: Call[]; direct: Set<ts.Node> } {
	const program = createProgram(packageRoot, roots);
	const checker = program.getTypeChecker();
	const sources = new Set(
		program
			.getSourceFiles()
			.filter((file) => !file.isDeclarationFile)
			.map((file) => resolve(file.fileName)),
	);
	const reachable = reachableNodes(program, checker, new Set(roots));
	const calls: Call[] = [];
	const direct = new Set<ts.Node>();
	for (const from of reachable) {
		for (const site of callsIn(from)) {
			if (ts.isCallExpression(site) && classify(checker, site, sources) !== undefined) direct.add(from);
			for (const declaration of declarationsOf(checker, site.expression)) {
				if (!sources.has(resolve(declaration.getSourceFile().fileName))) continue;
				for (const to of calleesOf(site, declaration)) if (reachable.has(to)) calls.push({ from, to, site });
			}
		}
	}
	return { calls, direct };
}

/** What a call runs: `new C()` runs C's constructor, not every method the reachability walk keeps for it. */
function calleesOf(site: ts.CallExpression | ts.NewExpression, declaration: ts.Declaration): readonly ts.Node[] {
	if (ts.isNewExpression(site) && ts.isClassDeclaration(declaration))
		return declaration.members.filter((member) => ts.isConstructorDeclaration(member));
	return targetsOf(declaration);
}

/** The functions that do sync work themselves or call one that does, to a fixpoint. */
function syncReaching(calls: readonly Call[], direct: ReadonlySet<ts.Node>): Set<ts.Node> {
	const callers = new Map<ts.Node, ts.Node[]>();
	for (const call of calls) callers.set(call.to, [...(callers.get(call.to) ?? []), call.from]);
	const reaching = new Set(direct);
	const queue = [...direct];
	while (queue.length > 0) {
		const current = queue.pop();
		if (current === undefined) continue;
		for (const caller of callers.get(current) ?? []) {
			if (reaching.has(caller)) continue;
			reaching.add(caller);
			queue.push(caller);
		}
	}
	return reaching;
}

/**
 * Walk the session path's call graph and report every call into a function that reaches synchronous work, grouped by
 * (callee, caller) with the number of call sites. A closure's calls are walked both as its own node and inside its
 * parent; each call site counts once.
 */
export function auditSyncCallers(options: SessionPathAuditOptions): readonly SyncCallerEdge[] {
	const packageRoot = resolve(options.packageRoot);
	const roots = [
		...(options.roots ?? sessionPathRoots(packageRoot)).map((root) => resolve(packageRoot, root)),
		...(options.extraRoots ?? []).map((root) => resolve(root)),
	];
	const { calls, direct } = callGraph(packageRoot, roots);
	const reaching = syncReaching(calls, direct);
	const fileOf = (node: ts.Node) => relative(packageRoot, node.getSourceFile().fileName).split("\\").join("/");
	const grouped = new Map<string, { edge: Omit<SyncCallerEdge, "count">; sites: Set<string> }>();
	for (const { to, site } of calls) {
		if (!reaching.has(to)) continue;
		const edge = {
			file: fileOf(to),
			symbol: enclosingSymbol(to),
			callerFile: fileOf(site),
			callerSymbol: enclosingSymbol(site),
		};
		// A function calling into itself (recursion, or a closure of its own) is no new way in.
		if (edge.file === edge.callerFile && edge.symbol === edge.callerSymbol) continue;
		const key = syncCallerKey(edge);
		const group = grouped.get(key) ?? { edge, sites: new Set<string>() };
		group.sites.add(`${site.getStart()}`);
		grouped.set(key, group);
	}
	return [...grouped.values()]
		.map(({ edge, sites }) => ({ ...edge, count: sites.size }))
		.sort((left, right) => compareCodepoints(syncCallerKey(left), syncCallerKey(right)));
}
