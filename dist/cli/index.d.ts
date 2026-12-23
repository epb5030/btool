import { type PendingDialog } from '../engine/browser.js';
/**
 * The value flag left without a value at the end of the line, if any. Only the command's own
 * flags count, so text that looks like a flag (type '#q' -t) is still text.
 */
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
export declare function describeRoute(r: {
    pattern: string;
    action: string;
    method?: string;
    status?: number;
    hits?: number;
}): string;
export declare function formatRoutes(routes: Array<{
    id: number;
    pattern: string;
    action: string;
    method?: string;
    status?: number;
    hits?: number;
}>): string;
export declare function formatDialogs(pending: PendingDialog[]): string;
export declare function formatNetworkEvent(ev: {
    method: string;
    url: string;
    state?: string;
    status?: number;
    error?: string;
    durationMs?: number;
    route?: string;
}): string;
