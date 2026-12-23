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
export declare function defaultDownloadDir(): string;
/** Firefox/Zen prefs that save downloads to `dir` without asking. */
export declare function firefoxDownloadPrefs(dir: string): string;
/** `name` in `dir`, or "name (1).ext", "name (2).ext", ... if taken. Never leaves `dir`. */
export declare function uniquePath(dir: string, name: string): string;
export declare class DownloadTracker {
    readonly dir: string;
    private list;
    /** Ids already returned by take(), so each wait reports a new download. */
    private reported;
    /** Folder fallback: files present (or already reported) that aren't new downloads. */
    private seenFiles;
    constructor(dir: string);
    all(): Download[];
    begin(id: string, url: string, suggestedName: string, totalBytes?: number): void;
    progress(id: string, bytes: number, totalBytes?: number): void;
    complete(id: string, filePath: string): void;
    cancel(id: string): void;
    /** Remember what's in the folder now, so the fallback only reports files that appear later. */
    snapshotFolder(): void;
    /** Folder fallback: a new file with no ".part" beside it (Firefox's in-progress name) is done. */
    scanFolder(): void;
    /** The oldest finished download not yet reported, marked as reported. */
    take(): Download | undefined;
    inProgress(): Download[];
    private get;
    private add;
    private readDir;
}
