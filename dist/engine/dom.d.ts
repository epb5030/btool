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
export declare const DEEP_DOM_JS = "\n  const __frameDoc = (el) => {\n    if (el.tagName !== 'IFRAME' && el.tagName !== 'FRAME') return null;\n    try { return el.contentDocument || null; } catch (e) { return null; }\n  };\n  const __roots = () => {\n    const out = [];\n    const visit = (root) => {\n      out.push(root);\n      for (const el of root.querySelectorAll('*')) {\n        if (el.shadowRoot) visit(el.shadowRoot);\n        const d = __frameDoc(el);\n        if (d && d.documentElement) visit(d);\n      }\n    };\n    visit(document);\n    return out;\n  };\n  const __find = (sel) => {\n    const direct = document.querySelector(sel);\n    if (direct) return direct;\n    for (const root of __roots()) {\n      if (root === document) continue;\n      const el = root.querySelector(sel);\n      if (el) return el;\n    }\n    return null;\n  };\n  const __findAll = (sel) => __roots().flatMap((root) => Array.from(root.querySelectorAll(sel)));\n  const __win = (el) => (el.ownerDocument && el.ownerDocument.defaultView) || window;\n  const __offset = (el) => {\n    let x = 0, y = 0;\n    let win = __win(el);\n    while (win && win !== window && win.frameElement) {\n      const fe = win.frameElement;\n      const r = fe.getBoundingClientRect();\n      x += r.left + fe.clientLeft;\n      y += r.top + fe.clientTop;\n      win = __win(fe);\n    }\n    return { x, y };\n  };\n  const __rect = (el) => {\n    const rects = el.getClientRects();\n    const b = rects.length ? rects[0] : el.getBoundingClientRect();\n    const o = __offset(el);\n    return { left: b.left + o.x, top: b.top + o.y, width: b.width, height: b.height };\n  };\n  const __hit = (x, y) => {\n    let ox = 0, oy = 0;\n    let hit = document.elementFromPoint(x, y);\n    for (let i = 0; hit && i < 32; i++) {\n      if (hit.shadowRoot) {\n        const inner = hit.shadowRoot.elementFromPoint(x - ox, y - oy);\n        if (inner && inner !== hit) { hit = inner; continue; }\n      }\n      const d = __frameDoc(hit);\n      if (d) {\n        const r = hit.getBoundingClientRect();\n        ox += r.left + hit.clientLeft;\n        oy += r.top + hit.clientTop;\n        const inner = d.elementFromPoint(x - ox, y - oy);\n        if (inner) { hit = inner; continue; }\n      }\n      break;\n    }\n    return hit;\n  };\n  const __contains = (a, b) => {\n    for (let n = b; n; n = n.parentNode || n.host) if (n === a) return true;\n    return false;\n  };\n  const __where = (el) => __win(el) !== window ? 'iframe' : (el.getRootNode() !== document ? 'shadow' : undefined);\n";
/** Wrap a script body (which may `return`) so it runs with the deep DOM helpers in scope. */
export declare function withDeepDom(body: string): string;
