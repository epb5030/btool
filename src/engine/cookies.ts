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

const SAME_SITE: Record<string, StoredCookie['sameSite']> = { strict: 'Strict', lax: 'Lax', none: 'None' };

function sameSite(v: unknown): StoredCookie['sameSite'] {
  return typeof v === 'string' ? SAME_SITE[v.toLowerCase()] : undefined; // 'default' etc.: unset
}

function compact<T extends object>(o: T): T {
  for (const k of Object.keys(o) as (keyof T)[]) if (o[k] === undefined) delete o[k];
  return o;
}

/** Any saved shape -> StoredCookie. Throws on an entry that has no name. */
export function normalizeCookie(raw: any): StoredCookie {
  if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string' || raw.name === '') {
    throw new Error('a cookie needs a name');
  }
  let value = '';
  let valueBase64: string | undefined;
  if (raw.value && typeof raw.value === 'object') {
    if (raw.value.type === 'base64') valueBase64 = String(raw.value.value ?? '');
    else value = String(raw.value.value ?? '');
  } else if (raw.value !== undefined && raw.value !== null) {
    value = String(raw.value);
  }
  if (typeof raw.valueBase64 === 'string') valueBase64 = raw.valueBase64;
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

export function fromCdpCookie(c: any): StoredCookie {
  return normalizeCookie(c);
}

export function fromBiDiCookie(c: any): StoredCookie {
  return normalizeCookie(c);
}

/** Network.setCookie / Storage.setCookies parameters. A cookie with no domain needs `url`. */
export function toCdpCookie(c: StoredCookie, url?: string): Record<string, any> {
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
export function toBiDiCookie(c: StoredCookie, fallbackDomain?: string): Record<string, any> {
  const domain = c.domain ?? fallbackDomain;
  if (!domain) throw new Error('no domain, and the current page has none to use');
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
