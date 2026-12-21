import { constants as osConstants } from 'node:os';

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

const SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/**
 * Make sure a long-running btool process (the MCP server or the daemon) closes its browser
 * however it ends: the client disconnects, it gets a signal, or it crashes. The browser is
 * spawned detached (in its own process group), so nothing else will stop it.
 *
 * SIGKILL can't be caught; a browser orphaned that way is still left behind, and its temp
 * profile is removed by the next `btool start` sweep once it is a day old.
 */
export function installShutdownHandlers(options: ShutdownOptions): ShutdownHandle {
  const log = options.log ?? ((msg: string) => process.stderr.write(`btool: ${msg}\n`));
  const timeoutMs = options.cleanupTimeoutMs ?? 10000;
  let shuttingDown: Promise<void> | null = null;

  const shutdown = (reason: string, code = 0): Promise<void> => {
    if (shuttingDown) return shuttingDown;
    shuttingDown = (async () => {
      log(`shutting down (${reason})`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          options.cleanup(),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              log(`cleanup did not finish within ${timeoutMs}ms; exiting anyway`);
              resolve();
            }, timeoutMs);
          })
        ]);
      } catch (err: any) {
        log(`cleanup failed: ${err?.message || err}`);
      } finally {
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
  process.once('unhandledRejection', (reason: any) => {
    log(`unhandled rejection: ${reason?.stack || reason}`);
    void shutdown('unhandledRejection', 1);
  });

  if (options.watchStdin) {
    process.stdin.once('end', () => void shutdown('stdin ended'));
    process.stdin.once('close', () => void shutdown('stdin closed'));
  }

  return { shutdown };
}
