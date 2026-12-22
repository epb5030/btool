import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Where the daemon listens. `BTOOL_SOCKET` overrides the default `~/.btool.sock`
 * (handy for running a second, separate daemon, and for tests).
 */
export function socketPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.BTOOL_SOCKET ? path.resolve(env.BTOOL_SOCKET) : path.join(os.homedir(), '.btool.sock');
}

/**
 * The daemon's log file: `BTOOL_LOG`, else `$XDG_STATE_HOME/btool/daemon.log`,
 * else `~/.local/state/btool/daemon.log` (the XDG default for state).
 */
export function logPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.BTOOL_LOG) return path.resolve(env.BTOOL_LOG);
  const stateHome = env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME)
    ? env.XDG_STATE_HOME
    : path.join(os.homedir(), '.local', 'state');
  return path.join(stateHome, 'btool', 'daemon.log');
}
