/**
 * Downloads (#44): where they go, and which have finished. The engine feeds it the browser's
 * download events (CDP Browser.download*, BiDi browsingContext.download*); for a Firefox build
 * without download events it falls back to looking for new files in the folder.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface Download {
  id: string;
  url: string;
  /** The name the server or page suggested. */
  suggestedName: string;
  state: 'in progress' | 'complete' | 'canceled';
  /** Where it was saved (complete only). */
  path?: string;
  bytes?: number;
  totalBytes?: number;
  started: number;
  finished?: number;
}

/** Downloads go here unless start --downloads says otherwise; it survives `btool stop`. */
export function defaultDownloadDir(): string {
  return process.env.BTOOL_DOWNLOADS || path.join(os.homedir(), 'Downloads', 'btool');
}

/** Firefox/Zen prefs that save downloads to `dir` without asking. */
export function firefoxDownloadPrefs(dir: string): string {
  const prefs: Array<[string, string | number | boolean]> = [
    ['browser.download.dir', dir],
    ['browser.download.folderList', 2],
    ['browser.download.useDownloadDir', true],
    ['browser.download.always_ask_before_handling_new_types', false],
    ['browser.download.start_downloads_in_tmp_dir', false],
    ['browser.download.manager.showWhenStarting', false],
    ['browser.download.alwaysOpenPanel', false],
    ['browser.download.panel.shown', true],
    ['browser.helperApps.neverAsk.saveToDisk', 'application/octet-stream,application/zip,application/pdf,text/csv,application/json,text/plain,application/x-gzip,application/x-tar']
  ];
  return '\n// btool: save downloads without asking (#44)\n' +
    prefs.map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n') + '\n';
}

/** `name` in `dir`, or "name (1).ext", "name (2).ext", ... if taken. Never leaves `dir`. */
export function uniquePath(dir: string, name: string): string {
  const safe = path.basename(name.replace(/[\\/]/g, '_')).replace(/^\.+$/, '') || 'download';
  const ext = path.extname(safe);
  const stem = safe.slice(0, safe.length - ext.length);
  let candidate = path.join(dir, safe);
  for (let n = 1; fs.existsSync(candidate); n++) candidate = path.join(dir, `${stem} (${n})${ext}`);
  return candidate;
}

export class DownloadTracker {
  private list: Download[] = [];
  /** Ids already returned by take(), so each wait reports a new download. */
  private reported = new Set<string>();
  /** Folder fallback: files present (or already reported) that aren't new downloads. */
  private seenFiles = new Set<string>();

  constructor(public readonly dir: string) {}

  all(): Download[] {
    return this.list.map((d) => ({ ...d }));
  }

  begin(id: string, url: string, suggestedName: string, totalBytes?: number): void {
    if (this.list.some((d) => d.id === id)) return;
    this.list.push({ id, url, suggestedName: suggestedName || 'download', state: 'in progress', started: Date.now(), totalBytes });
    if (this.list.length > 200) this.list.shift();
  }

  progress(id: string, bytes: number, totalBytes?: number): void {
    const d = this.get(id);
    if (d && d.state === 'in progress') {
      d.bytes = bytes;
      if (totalBytes) d.totalBytes = totalBytes;
    }
  }

  complete(id: string, filePath: string): void {
    const d = this.get(id) ?? this.add(id, filePath);
    d.state = 'complete';
    d.path = filePath;
    d.finished = Date.now();
    this.seenFiles.add(filePath);
    try {
      d.bytes = fs.statSync(filePath).size;
    } catch {
      // gone already
    }
  }

  cancel(id: string): void {
    const d = this.get(id);
    if (d && d.state === 'in progress') {
      d.state = 'canceled';
      d.finished = Date.now();
    }
  }

  /** Remember what's in the folder now, so the fallback only reports files that appear later. */
  snapshotFolder(): void {
    for (const f of this.readDir()) this.seenFiles.add(f);
  }

  /** Folder fallback: a new file with no ".part" beside it (Firefox's in-progress name) is done. */
  scanFolder(): void {
    const files = this.readDir();
    const names = new Set(files.map((f) => path.basename(f)));
    for (const file of files) {
      if (this.seenFiles.has(file) || file.endsWith('.part') || names.has(`${path.basename(file)}.part`)) continue;
      this.seenFiles.add(file);
      // A download the events already told us about, finishing under its own name.
      const pending = this.list.find((d) => d.state === 'in progress' && path.basename(file) === d.suggestedName);
      this.complete(pending?.id ?? `file:${file}`, file);
    }
  }

  /** The oldest finished download not yet reported, marked as reported. */
  take(): Download | undefined {
    const d = this.list.find((x) => x.state !== 'in progress' && !this.reported.has(x.id));
    if (d) this.reported.add(d.id);
    return d && { ...d };
  }

  inProgress(): Download[] {
    return this.list.filter((d) => d.state === 'in progress').map((d) => ({ ...d }));
  }

  private get(id: string): Download | undefined {
    return this.list.find((d) => d.id === id);
  }

  private add(id: string, filePath: string): Download {
    const d: Download = { id, url: '', suggestedName: path.basename(filePath), state: 'in progress', started: Date.now() };
    this.list.push(d);
    return d;
  }

  private readDir(): string[] {
    try {
      return fs.readdirSync(this.dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(this.dir, e.name));
    } catch {
      return [];
    }
  }
}
