const SAME_SITE = { strict: 'Strict', lax: 'Lax', none: 'None' };
function sameSite(v) {
    return typeof v === 'string' ? SAME_SITE[v.toLowerCase()] : undefined; // 'default' etc.: unset
}
function compact(o) {
    for (const k of Object.keys(o))
        if (o[k] === undefined)
            delete o[k];
    return o;
}
/** Any saved shape -> StoredCookie. Throws on an entry that has no name. */
export function normalizeCookie(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string' || raw.name === '') {
        throw new Error('a cookie needs a name');
    }
    let value = '';
    let valueBase64;
    if (raw.value && typeof raw.value === 'object') {
        if (raw.value.type === 'base64')
            valueBase64 = String(raw.value.value ?? '');
        else
            value = String(raw.value.value ?? '');
    }
    else if (raw.value !== undefined && raw.value !== null) {
        value = String(raw.value);
    }
    if (typeof raw.valueBase64 === 'string')
        valueBase64 = raw.valueBase64;
    const expiresRaw = raw.expires ?? raw.expiry;
    const expires = raw.session === true || typeof expiresRaw !== 'number' || !(expiresRaw > 0) ? undefined : expiresRaw;
    return compact({
        name: raw.name,
        value,
        valueBase64,
        domain: typeof raw.domain === 'string' && raw.domain ? raw.domain : undefined,
        path: typeof raw.path === 'string' && raw.path ? raw.path : undefined,
        expires,
        httpOnly: typeof raw.httpOnly === 'boolean' ? raw.httpOnly : undefined,
        secure: typeof raw.secure === 'boolean' ? raw.secure : undefined,
        sameSite: sameSite(raw.sameSite)
    });
}
export function fromCdpCookie(c) {
    return normalizeCookie(c);
}
export function fromBiDiCookie(c) {
    return normalizeCookie(c);
}
/** Network.setCookie / Storage.setCookies parameters. A cookie with no domain needs `url`. */
export function toCdpCookie(c, url) {
    const value = c.valueBase64 !== undefined ? Buffer.from(c.valueBase64, 'base64').toString('latin1') : c.value;
    return compact({
        name: c.name,
        value,
        domain: c.domain,
        url: c.domain ? undefined : url,
        path: c.path ?? '/',
        expires: c.expires,
        httpOnly: c.httpOnly,
        secure: c.secure,
        sameSite: c.sameSite
    });
}
/** A BiDi storage.PartialCookie; domain is required, from the cookie or the current page. */
export function toBiDiCookie(c, fallbackDomain) {
    const domain = c.domain ?? fallbackDomain;
    if (!domain)
        throw new Error('no domain, and the current page has none to use');
    return compact({
        name: c.name,
        value: c.valueBase64 !== undefined ? { type: 'base64', value: c.valueBase64 } : { type: 'string', value: c.value },
        domain,
        path: c.path ?? '/',
        expiry: c.expires === undefined ? undefined : Math.floor(c.expires),
        httpOnly: c.httpOnly,
        secure: c.secure,
        sameSite: c.sameSite?.toLowerCase()
    });
}
