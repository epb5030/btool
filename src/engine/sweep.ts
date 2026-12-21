import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { ProfileManager } from './profile.js';

export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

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
export function defaultSweepRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const extra = (env.BTOOL_SWEEP_DIRS || '').split(path.delimiter).filter(Boolean);
  return [...new Set([tmpdir(), '/tmp', ...extra].map((dir) => path.resolve(dir)))];
}

/**
 * Remove `btool-*` directories left behind by crashed sessions: older than maxAgeMs and
 * not owned by a live process (see ProfileManager.hasLiveOwner). Returns the removed paths.
 */
export async function sweepStaleDirs(options: SweepOptions = {}): Promise<string[]> {
  const roots = options.roots ?? defaultSweepRoots();
  const maxAgeMs = options.maxAgeMs ?? STALE_AFTER_MS;
  const now = options.now ?? Date.now;
  const removed: string[] = [];

  for (const dir of roots) {
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch {
      // Missing or inaccessible scan roots are nonfatal.
      continue;
    }

    for (const entry of entries) {
      if (!entry.startsWith('btool-')) continue;
      const fullPath = path.join(dir, entry);
      try {
        const stats = await fs.lstat(fullPath);
        if (!stats.isDirectory() || now() - stats.mtimeMs <= maxAgeMs) continue;
        if (await ProfileManager.hasLiveOwner(fullPath)) continue;
        await fs.rm(fullPath, { recursive: true });
        removed.push(fullPath);
        options.log?.(`🧹 Removed stale daemon directory: ${fullPath}`);
      } catch {
        // One entry may disappear or be inaccessible; keep scanning.
      }
    }
  }
  return removed;
}
