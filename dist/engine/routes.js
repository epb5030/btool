/** Compile a route pattern into a URL test. */
export function routeMatcher(pattern) {
    const re = /^\/(.+)\/([dimsuv]*)$/.exec(pattern);
    if (re) {
        let regex;
        try {
            regex = new RegExp(re[1], re[2]);
        }
        catch (err) {
            throw new Error(`Bad route pattern ${pattern}: ${err.message}`);
        }
        return (url) => regex.test(url);
    }
    if (pattern.includes('*')) {
        const glob = new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
        return (url) => glob.test(url);
    }
    return (url) => url.includes(pattern);
}
export function validateRoute(spec) {
    if (!spec || typeof spec.pattern !== 'string' || spec.pattern.trim() === '')
        throw new Error('A route needs a URL pattern');
    if (spec.action !== 'block' && spec.action !== 'mock')
        throw new Error(`Unknown route action '${spec.action}': use block or mock`);
    routeMatcher(spec.pattern); // throws on a bad regex
    if (spec.action === 'mock') {
        const status = spec.status ?? 200;
        if (!Number.isInteger(status) || status < 100 || status > 599)
            throw new Error(`Bad status ${spec.status}: use 100 to 599`);
        if (spec.body !== undefined && spec.bodyBase64 !== undefined)
            throw new Error('Give either a body or a base64 body, not both');
    }
    else if (spec.body !== undefined || spec.bodyBase64 !== undefined || spec.status !== undefined) {
        throw new Error('A block route takes no status or body');
    }
    return spec;
}
/** The response a mock route gives: status, header list and base64 body. */
export function mockResponse(route) {
    const body = route.bodyBase64 !== undefined ? Buffer.from(route.bodyBase64, 'base64') : Buffer.from(route.body ?? '', 'utf8');
    const headers = [];
    const given = Object.entries(route.headers ?? {});
    const hasType = given.some(([k]) => k.toLowerCase() === 'content-type');
    if (!hasType)
        headers.push({ name: 'Content-Type', value: route.contentType ?? guessContentType(route) });
    for (const [name, value] of given)
        headers.push({ name, value: String(value) });
    if (!given.some(([k]) => k.toLowerCase() === 'access-control-allow-origin')) {
        // So a page on another origin can read the mocked API response, as it usually could the real one.
        headers.push({ name: 'Access-Control-Allow-Origin', value: '*' });
    }
    return { status: route.status ?? 200, headers, bodyBase64: body.toString('base64') };
}
function guessContentType(route) {
    if (route.bodyBase64 !== undefined)
        return 'application/octet-stream';
    const text = (route.body ?? '').trim();
    if (text) {
        try {
            JSON.parse(text);
            return 'application/json';
        }
        catch {
            // not JSON
        }
        if (/^</.test(text))
            return 'text/html; charset=utf-8';
    }
    return 'text/plain; charset=utf-8';
}
/** Content-Type from a body file's extension. */
export function contentTypeForFile(file) {
    const ext = file.toLowerCase().split('.').pop() ?? '';
    return {
        json: 'application/json', html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
        js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', txt: 'text/plain; charset=utf-8',
        svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
        webp: 'image/webp', xml: 'application/xml', csv: 'text/csv'
    }[ext];
}
export class RouteTable {
    routes = [];
    seq = 0;
    get size() {
        return this.routes.length;
    }
    add(spec) {
        validateRoute(spec);
        const route = { ...spec, id: ++this.seq, hits: 0 };
        if (route.method)
            route.method = route.method.toUpperCase();
        this.routes.push({ ...route, test: routeMatcher(spec.pattern) });
        return { ...route };
    }
    /** By id, or every route with this exact pattern; no ref removes them all. Returns how many. */
    remove(ref) {
        const before = this.routes.length;
        if (ref === undefined || ref === '')
            this.routes = [];
        else if (typeof ref === 'number' || /^\d+$/.test(String(ref)))
            this.routes = this.routes.filter((r) => r.id !== Number(ref));
        else
            this.routes = this.routes.filter((r) => r.pattern !== ref);
        return before - this.routes.length;
    }
    list() {
        return this.routes.map(({ test, ...r }) => ({ ...r }));
    }
    /** The newest route matching the request (so a later route overrides an earlier one), counted as a hit. */
    match(url, method = 'GET') {
        for (let i = this.routes.length - 1; i >= 0; i--) {
            const r = this.routes[i];
            if (r.method && r.method !== method.toUpperCase())
                continue;
            if (r.test(url)) {
                r.hits++;
                const { test, ...route } = r;
                return route;
            }
        }
        return undefined;
    }
}
