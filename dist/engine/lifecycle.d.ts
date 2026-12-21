export interface ShutdownOptions {
    /** Releases resources (closes the browser, removes the temp profile). Runs at most once. */
    cleanup: () => Promise<void>;
    /**
     * Also exit when stdin ends or closes, which is how an MCP client disconnects.
     * stdin only emits 'end' while something reads it (the MCP stdio transport does);
     * this does not resume stdin itself, so no input is consumed before the transport attaches.
     */
    watchStdin?: boolean;
    /** Upper bound on cleanup before exiting anyway. */
    cleanupTimeoutMs?: number;
    log?: (msg: string) => void;
}
export interface ShutdownHandle {
    /** Run cleanup and exit with `code`. Safe to call more than once. */
    shutdown: (reason: string, code?: number) => Promise<void>;
}
/**
 * Make sure a long-running btool process (the MCP server or the daemon) closes its browser
 * however it ends: the client disconnects, it gets a signal, or it crashes. The browser is
 * spawned detached (in its own process group), so nothing else will stop it.
 *
 * SIGKILL can't be caught; a browser orphaned that way is still left behind, and its temp
 * profile is removed by the next `btool start` sweep once it is a day old.
 */
export declare function installShutdownHandlers(options: ShutdownOptions): ShutdownHandle;
