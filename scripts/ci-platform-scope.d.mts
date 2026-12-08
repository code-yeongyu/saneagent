export declare const PLATFORM_JOBS: readonly string[];
export declare const HEAVY_JOBS: readonly string[];
export declare const DOCS_ONLY_JOBS: readonly string[];
export declare function isDocsOnly(paths: readonly string[] | undefined): boolean;
export declare function classify(input: { event: string; changedPaths?: readonly string[] }): {
	full: boolean;
	docsOnly: boolean;
	reason: string;
};
export declare function verifyNeeds(
	needs: Record<string, { result: string }>,
	full: string,
	heavy?: string,
	docsOnly?: string,
): string[];
