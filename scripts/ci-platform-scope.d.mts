export declare const PLATFORM_JOBS: readonly string[];
export declare const HEAVY_JOBS: readonly string[];
export declare function classify(input: { event: string }): { full: boolean; reason: string };
export declare function verifyNeeds(
	needs: Record<string, { result: string }>,
	full: string,
	heavy?: string,
	eqCases?: string,
): string[];
