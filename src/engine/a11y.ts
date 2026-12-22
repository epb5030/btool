/**
 * A compact accessibility tree, built in the page from ARIA attributes and HTML's implicit
 * roles: landmarks, headings, form controls, links and buttons, with their accessible names,
 * states, and the btool element ID to act on them. It is a simplified take on the ARIA and
 * accname specs, meant to give an agent a small, structured view of the page, not to be a
 * conformance tool. Works the same over BiDi and CDP, and reaches into open shadow roots and
 * same-origin iframes.
 */

export interface A11yNode {
  role: string;
  name?: string;
  /** btool element ID: use it with click, type, fill, ... */
  id?: number;
  props?: Record<string, string | number | boolean>;
  children?: A11yNode[];
}

export const A11Y_MAX_NODES = 1500;

/** Page script body (run with withDeepDom) returning { tree: A11yNode[], count, truncated }. */
export const A11Y_SCRIPT = `
  const MAX = ${A11Y_MAX_NODES};
  const LANDMARKS = new Set(['banner', 'navigation', 'main', 'contentinfo', 'complementary', 'search', 'form', 'region', 'dialog', 'alertdialog']);
  const WIDGETS = new Set(['link', 'button', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option',
    'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'switch', 'slider', 'spinbutton', 'treeitem', 'gridcell']);
  const KEEP = new Set([...LANDMARKS, ...WIDGETS, 'heading', 'img', 'alert', 'status', 'tablist', 'menu', 'menubar', 'tree', 'grid', 'table', 'iframe']);
  const clean = (t) => (t || '').replace(/\\s+/g, ' ').trim();
  const cut = (t) => t.length > 80 ? t.slice(0, 77) + '...' : t;

  const implicitRole = (el) => {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    switch (tag) {
      case 'a': case 'area': return el.hasAttribute('href') ? 'link' : null;
      case 'button': case 'summary': return 'button';
      case 'input':
        if (type === 'hidden') return null;
        if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'range') return 'slider';
        if (type === 'number') return 'spinbutton';
        if (type === 'search') return el.hasAttribute('list') ? 'combobox' : 'searchbox';
        if (['color', 'date', 'datetime-local', 'month', 'time', 'week', 'file'].includes(type)) return 'textbox';
        return el.hasAttribute('list') ? 'combobox' : 'textbox';
      case 'textarea': return 'textbox';
      case 'select': return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': return 'heading';
      case 'nav': return 'navigation';
      case 'main': return 'main';
      case 'aside': return 'complementary';
      case 'search': return 'search';
      case 'dialog': return 'dialog';
      case 'img': return el.getAttribute('alt') === '' ? null : 'img';
      case 'iframe': return 'iframe';
      case 'table': return 'table';
      // header/footer are landmarks only when not inside an article, section, aside, main or nav.
      case 'header': case 'footer':
        return el.parentElement && el.parentElement.closest('article, section, aside, main, nav') ? null : (tag === 'header' ? 'banner' : 'contentinfo');
      case 'form': case 'section': return null; // landmarks only when named, handled below
    }
    if (el.isContentEditable && (!el.parentElement || !el.parentElement.isContentEditable)) return 'textbox';
    return null;
  };

  const textOf = (el) => clean(el.innerText !== undefined ? el.innerText : el.textContent);
  // Name from content: text, plus image alt text and child aria-labels (a logo link's name
  // is its image's alt), skipping hidden parts.
  const contentName = (el) => {
    const parts = [];
    const visit = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) { parts.push(c.textContent); continue; }
        if (c.nodeType !== 1) continue;
        if (c.hidden || c.getAttribute('aria-hidden') === 'true') continue;
        const st = __win(c).getComputedStyle(c);
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        const label = c.getAttribute('aria-label');
        if (label) { parts.push(' ' + label + ' '); continue; }
        if (c.tagName === 'IMG' || (c.tagName === 'INPUT' && c.type === 'image')) { parts.push(' ' + (c.getAttribute('alt') || '') + ' '); continue; }
        if (c.tagName === 'svg' || c.tagName === 'SVG') { const t = c.querySelector('title'); if (t) parts.push(' ' + t.textContent + ' '); continue; }
        const block = st.display !== 'inline';
        if (block) parts.push(' ');
        visit(c);
        if (block) parts.push(' ');
      }
    };
    visit(el);
    return clean(parts.join(''));
  };
  const byIds = (el, attr) => {
    const ids = (el.getAttribute(attr) || '').split(/\\s+/).filter(Boolean);
    const root = el.getRootNode();
    return clean(ids.map((id) => { const n = root.getElementById ? root.getElementById(id) : null; return n ? textOf(n) : ''; }).join(' '));
  };

  const nameOf = (el, role) => {
    let n = byIds(el, 'aria-labelledby') || clean(el.getAttribute('aria-label'));
    if (n) return n;
    const tag = el.tagName.toLowerCase();
    if ((tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'meter' || tag === 'progress') && el.labels && el.labels.length) {
      n = clean(Array.from(el.labels).map(textOf).join(' '));
      if (n) return n;
    }
    if (tag === 'input' && ['button', 'submit', 'reset'].includes((el.type || '').toLowerCase())) {
      return clean(el.value) || (el.type === 'submit' ? 'Submit' : el.type === 'reset' ? 'Reset' : '');
    }
    if (tag === 'img' || (tag === 'input' && el.type === 'image')) return clean(el.getAttribute('alt')) || clean(el.getAttribute('title'));
    if (tag === 'iframe') return clean(el.getAttribute('title')) || clean(el.getAttribute('name'));
    if (['link', 'button', 'heading', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem', 'checkbox', 'radio', 'switch', 'gridcell'].includes(role)) {
      n = contentName(el);
      if (n) return n;
    }
    if (tag === 'fieldset') { const l = el.querySelector('legend'); if (l) return textOf(l); }
    return clean(el.getAttribute('placeholder')) || clean(el.getAttribute('title'));
  };

  const hiddenSelf = (el) => {
    if (el.hidden || el.getAttribute('aria-hidden') === 'true' || el.inert) return true;
    const st = __win(el).getComputedStyle(el);
    return st.display === 'none' || st.visibility === 'hidden';
  };

  const propsOf = (el, role) => {
    const p = {};
    const aria = (a) => el.getAttribute('aria-' + a);
    if (el.disabled || aria('disabled') === 'true') p.disabled = true;
    if (role === 'heading') p.level = Number(aria('level')) || Number(el.tagName.slice(1)) || 2;
    if (role === 'checkbox' || role === 'radio' || role === 'switch' || role === 'menuitemcheckbox' || role === 'menuitemradio') {
      const a = aria('checked');
      p.checked = a === 'mixed' ? 'mixed' : a !== null ? a === 'true' : !!el.checked;
    }
    if (aria('pressed') !== null) p.pressed = aria('pressed') === 'true';
    if (aria('expanded') !== null) p.expanded = aria('expanded') === 'true';
    if (aria('selected') === 'true' || (role === 'option' && el.selected)) p.selected = true;
    if (el.required || aria('required') === 'true') p.required = true;
    if (el.readOnly || aria('readonly') === 'true') p.readonly = true;
    if (aria('invalid') === 'true') p.invalid = true;
    if (['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider'].includes(role)) {
      let v = 'value' in el && typeof el.value === 'string' ? el.value : (el.isContentEditable ? textOf(el) : aria('valuenow') || '');
      if (el.type === 'password' && v) v = '•'.repeat(Math.min(v.length, 8));
      if (el.tagName === 'SELECT') v = Array.from(el.selectedOptions).map((o) => clean(o.label)).join(', ');
      p.value = cut(String(v));
    }
    if (el.tagName === 'A' && el.getAttribute('href')) p.href = cut(el.getAttribute('href'));
    if (el.getRootNode().activeElement === el) p.focused = true;
    return p;
  };

  let count = 0;
  let truncated = false;
  const walk = (node, out) => {
    for (const el of node.children || []) {
      if (count >= MAX) { truncated = true; return; }
      if (el.classList && el.classList.contains('btool-badge')) continue;
      if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE' || el.tagName === 'TEMPLATE' || el.tagName === 'NOSCRIPT') continue;
      if (hiddenSelf(el)) continue;
      const explicit = (el.getAttribute('role') || '').trim().split(/\\s+/)[0] || null;
      let role = explicit && explicit !== 'presentation' && explicit !== 'none' ? explicit : (explicit ? null : implicitRole(el));
      const tag = el.tagName.toLowerCase();
      let name = role ? nameOf(el, role) : '';
      if (!role && (tag === 'form' || tag === 'section')) {
        name = nameOf(el, 'region');
        if (name) role = tag === 'form' ? 'form' : 'region';
      }
      // Named (or ID'd) generic elements are noise; keep only the roles worth acting on or orienting by.
      const keep = role && KEEP.has(role) && !(role === 'img' && !name);
      let target = out;
      if (keep) {
        const n = { role };
        if (name) n.name = cut(name);
        const bid = el.getAttribute('data-btool-id');
        if (bid) n.id = Number(bid);
        const props = propsOf(el, role);
        if (Object.keys(props).length) n.props = props;
        out.push(n);
        count++;
        target = n.children = [];
      }
      // A widget's own descendants (a button's icon and label) add nothing, except in the
      // widgets that contain others. A native <select>'s options are summed up in its value.
      const descend = !keep || !WIDGETS.has(role) || role === 'listbox' || role === 'combobox';
      if (descend && tag !== 'select') {
        if (el.shadowRoot) walk(el.shadowRoot, target);
        const d = __frameDoc(el);
        if (d && d.body) walk(d.body, target);
        walk(el, target);
      }
      if (keep && !target.length) delete out[out.length - 1].children;
    }
  };
  const tree = [];
  walk(document.body || document.documentElement, tree);
  return { tree, count, truncated };
`;

/** Render the tree as indented lines: `- role "name" [id] prop=value ...`. */
export function formatA11y(nodes: A11yNode[], depth = 0): string {
  const lines: string[] = [];
  for (const n of nodes) {
    let line = `${'  '.repeat(depth)}- ${n.role}`;
    if (n.name) line += ` ${JSON.stringify(n.name)}`;
    if (n.id !== undefined) line += ` [${n.id}]`;
    for (const [k, v] of Object.entries(n.props ?? {})) {
      line += v === true ? ` ${k}` : ` ${k}=${typeof v === 'string' ? JSON.stringify(v) : v}`;
    }
    lines.push(line);
    if (n.children?.length) lines.push(formatA11y(n.children, depth + 1));
  }
  return lines.join('\n');
}
