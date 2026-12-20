import { constants as osConstants } from 'node:os';
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
/**
 * Make sure a long-running btool process (the MCP server or the daemon) closes its browser
 * however it ends: the client disconnects, it gets a signal, or it crashes. The browser is
 * spawned detached (in its own process group), so nothing else will stop it.
 *
 * SIGKILL can't be caught; a browser orphaned that way is still left behind, and its temp
 * profile is removed by the next `btool start` sweep once it is a day old.
 */
export function installShutdownHandlers(options) {
    const log = options.log ?? ((msg) => process.stderr.write(`btool: ${msg}\n`));
    const timeoutMs = options.cleanupTimeoutMs ?? 10000;
    let shuttingDown = null;
    const shutdown = (reason, code = 0) => {
        if (shuttingDown)
            return shuttingDown;
        shuttingDown = (async () => {
            log(`shutting down (${reason})`);
            let timer;
            try {
                await Promise.race([
                    options.cleanup(),
                    new Promise((resolve) => {
                        timer = setTimeout(() => {
                            log(`cleanup did not finish within ${timeoutMs}ms; exiting anyway`);
                            resolve();
                        }, timeoutMs);
                    })
                ]);
            }
            catch (err) {
                log(`cleanup failed: ${err?.message || err}`);
            }
            finally {
                clearTimeout(timer);
            }
            process.exit(code);
        })();
        return shuttingDown;
    };
    for (const sig of SIGNALS) {
        process.once(sig, () => void shutdown(sig, 128 + (osConstants.signals[sig] ?? 0)));
    }
    process.once('uncaughtException', (err) => {
        log(`uncaught exception: ${err?.stack || err}`);
        void shutdown('uncaughtException', 1);
    });
    process.once('unhandledRejection', (reason) => {
        log(`unhandled rejection: ${reason?.stack || reason}`);
        void shutdown('unhandledRejection', 1);
    });
    if (options.watchStdin) {
        process.stdin.once('end', () => void shutdown('stdin ended'));
        process.stdin.once('close', () => void shutdown('stdin closed'));
    }
    return { shutdown };
}
