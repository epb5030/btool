/**
 * Helpers injected at the top of btool's page scripts, so element lookup, hit testing and
 * coordinates reach into open shadow roots and same-origin iframes.
 *
 * - __roots(): the top document, then every open shadow root and same-origin (i)frame
 *   document inside it, depth first.
 * - __find(sel) / __findAll(sel): querySelector(All) across all of them; the top document
 *   is tried first, so ordinary pages behave exactly as before.
 * - __rect(el): el's first box in top-level viewport coordinates (frame offsets added).
 * - __hit(x, y): the deepest element at a top-level viewport point, through shadow roots
 *   and iframes.
 * - __contains(a, b): whether b is a or inside it, across shadow boundaries.
 * - __win(el): the window el belongs to (its realm: use __win(el).HTMLInputElement etc.,
 *   since `instanceof HTMLInputElement` is false for an element in an iframe).
 * - __where(el): 'iframe', 'shadow' or undefined.
 *
 * Closed shadow roots and cross-origin iframes can't be reached from page script.
 */
export const DEEP_DOM_JS = `
  const __frameDoc = (el) => {
    if (el.tagName !== 'IFRAME' && el.tagName !== 'FRAME') return null;
    try { return el.contentDocument || null; } catch (e) { return null; }
  };
  const __roots = () => {
    const out = [];
    const visit = (root) => {
      out.push(root);
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) visit(el.shadowRoot);
        const d = __frameDoc(el);
        if (d && d.documentElement) visit(d);
      }
    };
    visit(document);
    return out;
  };
  const __find = (sel) => {
    const direct = document.querySelector(sel);
    if (direct) return direct;
    for (const root of __roots()) {
      if (root === document) continue;
      const el = root.querySelector(sel);
      if (el) return el;
    }
    return null;
  };
  const __findAll = (sel) => __roots().flatMap((root) => Array.from(root.querySelectorAll(sel)));
  const __win = (el) => (el.ownerDocument && el.ownerDocument.defaultView) || window;
  const __offset = (el) => {
    let x = 0, y = 0;
    let win = __win(el);
    while (win && win !== window && win.frameElement) {
      const fe = win.frameElement;
      const r = fe.getBoundingClientRect();
      x += r.left + fe.clientLeft;
      y += r.top + fe.clientTop;
      win = __win(fe);
    }
    return { x, y };
  };
  const __rect = (el) => {
    const rects = el.getClientRects();
    const b = rects.length ? rects[0] : el.getBoundingClientRect();
    const o = __offset(el);
    return { left: b.left + o.x, top: b.top + o.y, width: b.width, height: b.height };
  };
  const __hit = (x, y) => {
    let ox = 0, oy = 0;
    let hit = document.elementFromPoint(x, y);
    for (let i = 0; hit && i < 32; i++) {
      if (hit.shadowRoot) {
        const inner = hit.shadowRoot.elementFromPoint(x - ox, y - oy);
        if (inner && inner !== hit) { hit = inner; continue; }
      }
      const d = __frameDoc(hit);
      if (d) {
        const r = hit.getBoundingClientRect();
        ox += r.left + hit.clientLeft;
        oy += r.top + hit.clientTop;
        const inner = d.elementFromPoint(x - ox, y - oy);
        if (inner) { hit = inner; continue; }
      }
      break;
    }
    return hit;
  };
  const __contains = (a, b) => {
    for (let n = b; n; n = n.parentNode || n.host) if (n === a) return true;
    return false;
  };
  const __where = (el) => __win(el) !== window ? 'iframe' : (el.getRootNode() !== document ? 'shadow' : undefined);
`;

/** Wrap a script body (which may `return`) so it runs with the deep DOM helpers in scope. */
export function withDeepDom(body: string): string {
  return `(() => {${DEEP_DOM_JS}\n${body}\n})()`;
}
