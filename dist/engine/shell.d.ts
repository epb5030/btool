export interface ExecResult {
    stdout: string;
    stderr: string;
    /** Always a number: the command's exit code, 124 on timeout, or 128 + signal number. */
    exitCode: number;
    timedOut?: boolean;
    signal?: string;
    truncated?: boolean;
}
export interface ExecOptions {
    cwd?: string;
    /** Kill the command (and anything it started) after this many ms. 0 or undefined = no limit. */
    timeoutMs?: number;
    /** Per-stream output cap; extra output is dropped and `truncated` is set. */
    maxBuffer?: number;
}
export declare class ShellRunner {
    static run(command: string, cwdOrOptions?: string | ExecOptions): Promise<ExecResult>;
}
