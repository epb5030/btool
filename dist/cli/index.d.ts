/** The first value flag that is the last argument (so has no value), if any. */
export declare function flagMissingValue(args: string[]): string | undefined;
export declare function handleCLI(args: string[]): Promise<void>;
export declare function formatTabs(tabs: Array<{
    index: number;
    id: string;
    url: string;
    title: string;
    active: boolean;
    opener?: string;
}>): string;
export declare function formatNetworkEvent(ev: {
    method: string;
    url: string;
    state?: string;
    status?: number;
    error?: string;
    durationMs?: number;
}): string;
