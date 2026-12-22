/**
 * The cookie format btool saves, and conversions to and from each protocol, so a file saved
 * from one browser loads into the other (#37). Loading also accepts the raw shapes that older
 * builds saved: CDP's (expires -1 / session) and BiDi's (value as {type, value}, expiry).
 */
export interface StoredCookie {
    name: string;
    /** Text value. A BiDi cookie whose value is not text keeps it in valueBase64 instead. */
    value: string;
    valueBase64?: string;
    domain?: string;
    path?: string;
    /** Seconds since the epoch; absent for a session cookie. */
    expires?: number;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: 'Strict' | 'Lax' | 'None';
}
export interface CookieLoadFailure {
    name: string;
    domain?: string;
    error: string;
}
/** Any saved shape -> StoredCookie. Throws on an entry that has no name. */
export declare function normalizeCookie(raw: any): StoredCookie;
export declare function fromCdpCookie(c: any): StoredCookie;
export declare function fromBiDiCookie(c: any): StoredCookie;
/** Network.setCookie / Storage.setCookies parameters. A cookie with no domain needs `url`. */
export declare function toCdpCookie(c: StoredCookie, url?: string): Record<string, any>;
/** A BiDi storage.PartialCookie; domain is required, from the cookie or the current page. */
export declare function toBiDiCookie(c: StoredCookie, fallbackDomain?: string): Record<string, any>;
