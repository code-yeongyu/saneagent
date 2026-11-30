export declare const FULL_CI_LABEL: string;
export declare const PLATFORM_JOBS: readonly string[];
export declare const HEAVY_JOBS: readonly string[];
export declare function classify(input: { event: string; labels: string[] }): { full: boolean; reason: string };
export declare function verifyNeeds(needs: Record<string, { result: string }>, full: string, heavy?: string): string[];
