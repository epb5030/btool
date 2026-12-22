/**
 * Where the daemon listens. `BTOOL_SOCKET` overrides the default `~/.btool.sock`
 * (handy for running a second, separate daemon, and for tests).
 */
export declare function socketPath(env?: NodeJS.ProcessEnv): string;
/**
 * The daemon's log file: `BTOOL_LOG`, else `$XDG_STATE_HOME/btool/daemon.log`,
 * else `~/.local/state/btool/daemon.log` (the XDG default for state).
 */
export declare function logPath(env?: NodeJS.ProcessEnv): string;
