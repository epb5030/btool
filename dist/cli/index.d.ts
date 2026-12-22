export declare function handleCLI(args: string[]): Promise<void>;
export declare function formatNetworkEvent(ev: {
    method: string;
    url: string;
    state?: string;
    status?: number;
    error?: string;
    durationMs?: number;
}): string;
