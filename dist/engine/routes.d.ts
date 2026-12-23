/**
 * Request routes (#45): block requests, or answer them with a made-up response, by URL.
 * The engine intercepts with the CDP Fetch domain (Brave) or network.addIntercept (BiDi)
 * while at least one route exists, and asks routeFor() what to do with each request.
 */
export interface RouteSpec {
    /** Substring of the URL, a glob with * (matched against the whole URL), or /regex/flags. */
    pattern: string;
    action: 'block' | 'mock';
    /** mock: HTTP status. Default 200. */
    status?: number;
    /** mock: body as text, or as base64 (for binary bodies). */
    body?: string;
    bodyBase64?: string;
    /** mock: extra response headers. */
    headers?: Record<string, string>;
    /** mock: Content-Type. Default: guessed from the body (JSON or text). */
    contentType?: string;
    /** Only requests with this method (GET, POST, ...). Default: any. */
    method?: string;
}
export interface Route extends RouteSpec {
    id: number;
    /** Requests it has handled. */
    hits: number;
}
/** Compile a route pattern into a URL test. */
export declare function routeMatcher(pattern: string): (url: string) => boolean;
export declare function validateRoute(spec: RouteSpec): RouteSpec;
/** The response a mock route gives: status, header list and base64 body. */
export declare function mockResponse(route: RouteSpec): {
    status: number;
    headers: Array<{
        name: string;
        value: string;
    }>;
    bodyBase64: string;
};
/** Content-Type from a body file's extension. */
export declare function contentTypeForFile(file: string): string | undefined;
export declare class RouteTable {
    private routes;
    private seq;
    get size(): number;
    add(spec: RouteSpec): Route;
    /** By id, or every route with this exact pattern; no ref removes them all. Returns how many. */
    remove(ref?: string | number): number;
    list(): Route[];
    /** The newest route matching the request (so a later route overrides an earlier one), counted as a hit. */
    match(url: string, method?: string): Route | undefined;
}
