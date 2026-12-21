export declare const STALE_AFTER_MS: number;
export interface SweepOptions {
    /** Directories to scan (top level only). Defaults to defaultSweepRoots(). */
    roots?: string[];
    /** Entries older than this, by mtime, are candidates. Default: 24 hours. */
    maxAgeMs?: number;
    /** Clock, for tests. */
    now?: () => number;
    log?: (msg: string) => void;
}
/**
 * The OS temp dir and /tmp, plus any extra directories listed in BTOOL_SWEEP_DIRS
 * (separated like PATH), for setups where TMPDIR has changed between runs.
 */
export declare function defaultSweepRoots(env?: NodeJS.ProcessEnv): string[];
/**
 * Remove `btool-*` directories left behind by crashed sessions: older than maxAgeMs and
 * not owned by a live process (see ProfileManager.hasLiveOwner). Returns the removed paths.
 */
export declare function sweepStaleDirs(options?: SweepOptions): Promise<string[]>;
