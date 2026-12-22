/**
 * Real input for both protocols: the CDP Input.* messages and WebDriver BiDi
 * input.performActions sources that a mouse click, a key press or typed text turn into.
 * Pure functions, so they can be tested without a browser.
 */

export interface KeyDef {
  /** KeyboardEvent.key */
  key: string;
  /** KeyboardEvent.code */
  code: string;
  /** Legacy keyCode, which CDP needs as windowsVirtualKeyCode. */
  keyCode: number;
  /** Text the key inserts, if any. */
  text?: string;
  /** The WebDriver key value (a private-use code point for special keys). */
  wd: string;
  /** Modifier bit for CDP: Alt 1, Control 2, Meta 4, Shift 8. */
  modifier?: number;
}

const SPECIAL: Record<string, Omit<KeyDef, 'key'>> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r', wd: '\uE007' },
  Tab: { code: 'Tab', keyCode: 9, wd: '\uE004' },
  Backspace: { code: 'Backspace', keyCode: 8, wd: '\uE003' },
  Delete: { code: 'Delete', keyCode: 46, wd: '\uE017' },
  Escape: { code: 'Escape', keyCode: 27, wd: '\uE00C' },
  ' ': { code: 'Space', keyCode: 32, text: ' ', wd: ' ' },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37, wd: '\uE012' },
  ArrowUp: { code: 'ArrowUp', keyCode: 38, wd: '\uE013' },
  ArrowRight: { code: 'ArrowRight', keyCode: 39, wd: '\uE014' },
  ArrowDown: { code: 'ArrowDown', keyCode: 40, wd: '\uE015' },
  Home: { code: 'Home', keyCode: 36, wd: '\uE011' },
  End: { code: 'End', keyCode: 35, wd: '\uE010' },
  PageUp: { code: 'PageUp', keyCode: 33, wd: '\uE00E' },
  PageDown: { code: 'PageDown', keyCode: 34, wd: '\uE00F' },
  Insert: { code: 'Insert', keyCode: 45, wd: '\uE016' },
  Shift: { code: 'ShiftLeft', keyCode: 16, wd: '\uE008', modifier: 8 },
  Control: { code: 'ControlLeft', keyCode: 17, wd: '\uE009', modifier: 2 },
  Alt: { code: 'AltLeft', keyCode: 18, wd: '\uE00A', modifier: 1 },
  Meta: { code: 'MetaLeft', keyCode: 91, wd: '\uE03D', modifier: 4 }
};
for (let i = 1; i <= 12; i++) {
  SPECIAL[`F${i}`] = { code: `F${i}`, keyCode: 111 + i, wd: String.fromCharCode(0xe030 + i) };
}

const ALIASES: Record<string, string> = {
  ctrl: 'Control', control: 'Control', shift: 'Shift', alt: 'Alt', option: 'Alt',
  meta: 'Meta', cmd: 'Meta', command: 'Meta', super: 'Meta',
  enter: 'Enter', return: 'Enter', tab: 'Tab', backspace: 'Backspace', delete: 'Delete', del: 'Delete',
  escape: 'Escape', esc: 'Escape', space: ' ', spacebar: ' ',
  arrowleft: 'ArrowLeft', left: 'ArrowLeft', arrowup: 'ArrowUp', up: 'ArrowUp',
  arrowright: 'ArrowRight', right: 'ArrowRight', arrowdown: 'ArrowDown', down: 'ArrowDown',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', insert: 'Insert'
};

const SHIFTED_PUNCT = '~!@#$%^&*()_+{}|:"<>?';
const PUNCT_CODES: Record<string, string> = {
  '`': 'Backquote', '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight', '\\': 'Backslash',
  ';': 'Semicolon', "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash'
};

/** Look up one key by name ("Enter", "esc", "F5") or as the single character it types. */
export function keyDef(name: string): KeyDef {
  const special = SPECIAL[name] ? name : ALIASES[name.toLowerCase()];
  if (special) return { key: special, ...SPECIAL[special] };
  if (/^f([1-9]|1[0-2])$/i.test(name)) return { key: name.toUpperCase(), ...SPECIAL[name.toUpperCase()] };
  if ([...name].length !== 1) {
    throw new Error(`Unknown key '${name}'. Use a single character or a key name like Enter, Tab, Escape, ArrowDown, F5, Control+a`);
  }
  const ch = name;
  if (ch === '\n' || ch === '\r') return { key: 'Enter', ...SPECIAL.Enter };
  if (ch === '\t') return { key: 'Tab', ...SPECIAL.Tab };
  if (/[a-z]/i.test(ch)) return { key: ch, code: `Key${ch.toUpperCase()}`, keyCode: ch.toUpperCase().charCodeAt(0), text: ch, wd: ch };
  if (/[0-9]/.test(ch)) return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0), text: ch, wd: ch };
  if (ch === ' ') return { key: ' ', ...SPECIAL[' '] };
  // Anything else (punctuation, accents, emoji): the key is the character itself.
  return { key: ch, code: PUNCT_CODES[ch] ?? '', keyCode: 0, text: ch, wd: ch };
}

/** "Control+Shift+t" -> modifiers [Control, Shift] and key t. "Control++" presses "+". */
export function parseChord(chord: string): { modifiers: KeyDef[]; key: KeyDef } {
  if (!chord) throw new Error('No key given');
  const parts = chord.length > 1 && chord.endsWith('++') ? [...chord.slice(0, -2).split('+'), '+'] : chord.split('+');
  if (parts.some((p) => p === '')) throw new Error(`Can't parse key '${chord}'`);
  const defs = parts.map(keyDef);
  const key = defs.pop()!;
  for (const m of defs) {
    if (!m.modifier) throw new Error(`'${m.key}' in '${chord}' is not a modifier (use Control, Shift, Alt or Meta)`);
  }
  return { modifiers: defs, key };
}

// ---- CDP ----

export type CdpCall = { method: string; params: Record<string, unknown> };

function cdpKey(type: 'keyDown' | 'rawKeyDown' | 'keyUp', def: KeyDef, modifiers: number, withText: boolean): CdpCall {
  const params: Record<string, unknown> = {
    type,
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.keyCode,
    modifiers
  };
  if (withText && def.text !== undefined) {
    params.text = def.text;
    params.unmodifiedText = def.text;
  }
  return { method: 'Input.dispatchKeyEvent', params };
}

/** Key presses for a chord: modifiers down, key down/up, modifiers up. */
export function cdpChord(chord: string): CdpCall[] {
  const { modifiers, key } = parseChord(chord);
  const calls: CdpCall[] = [];
  let mask = 0;
  for (const m of modifiers) {
    mask |= m.modifier!;
    calls.push(cdpKey('rawKeyDown', m, mask, false));
  }
  // With Control/Alt/Meta held, a key is a shortcut and inserts no text (Shift+a still types "A").
  const shortcut = (mask & (1 | 2 | 4)) !== 0;
  let def = key;
  if (mask === 8 && key.text && key.text.length === 1 && /[a-z]/.test(key.text)) {
    def = { ...key, key: key.text.toUpperCase(), text: key.text.toUpperCase() };
  }
  const typesText = !shortcut && def.text !== undefined;
  calls.push(cdpKey(typesText ? 'keyDown' : 'rawKeyDown', def, mask, typesText));
  calls.push(cdpKey('keyUp', def, mask, false));
  for (const m of [...modifiers].reverse()) {
    mask &= ~m.modifier!;
    calls.push(cdpKey('keyUp', m, mask, false));
  }
  return calls;
}

/**
 * Typing text key by key. Characters a US keyboard can't produce (accents, CJK, emoji)
 * go through Input.insertText, as an IME would.
 */
export function cdpType(text: string): CdpCall[] {
  const calls: CdpCall[] = [];
  for (const ch of text) {
    const def = keyDef(ch);
    const typable = def.code !== '' || SHIFTED_PUNCT.includes(ch);
    if (!typable) {
      calls.push({ method: 'Input.insertText', params: { text: ch } });
      continue;
    }
    const shifted = /[A-Z]/.test(ch) || SHIFTED_PUNCT.includes(ch);
    calls.push(cdpKey(def.text !== undefined ? 'keyDown' : 'rawKeyDown', def, shifted ? 8 : 0, true));
    calls.push(cdpKey('keyUp', def, shifted ? 8 : 0, false));
  }
  return calls;
}

export type MouseButton = 'left' | 'right' | 'middle';

export function cdpClick(x: number, y: number, button: MouseButton = 'left', clickCount = 1): CdpCall[] {
  const calls: CdpCall[] = [{ method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x, y, button: 'none', buttons: 0 } }];
  const mask = { left: 1, right: 2, middle: 4 }[button];
  for (let n = 1; n <= clickCount; n++) {
    calls.push({ method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x, y, button, buttons: mask, clickCount: n } });
    calls.push({ method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: n } });
  }
  return calls;
}

export function cdpHover(x: number, y: number): CdpCall[] {
  return [{ method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x, y, button: 'none', buttons: 0 } }];
}

export function cdpWheel(x: number, y: number, deltaX: number, deltaY: number): CdpCall[] {
  return [{ method: 'Input.dispatchMouseEvent', params: { type: 'mouseWheel', x, y, deltaX, deltaY } }];
}

// ---- WebDriver BiDi (input.performActions sources) ----

export type BiDiSource = Record<string, unknown>;

const BIDI_BUTTON = { left: 0, middle: 1, right: 2 };

export function bidiClick(x: number, y: number, button: MouseButton = 'left', clickCount = 1): BiDiSource[] {
  const actions: Record<string, unknown>[] = [{ type: 'pointerMove', x: Math.round(x), y: Math.round(y), origin: 'viewport' }];
  for (let n = 0; n < clickCount; n++) {
    actions.push({ type: 'pointerDown', button: BIDI_BUTTON[button] }, { type: 'pointerUp', button: BIDI_BUTTON[button] });
  }
  return [{ type: 'pointer', id: 'btool-mouse', parameters: { pointerType: 'mouse' }, actions }];
}

export function bidiHover(x: number, y: number): BiDiSource[] {
  return [{ type: 'pointer', id: 'btool-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerMove', x: Math.round(x), y: Math.round(y), origin: 'viewport' }] }];
}

export function bidiWheel(x: number, y: number, deltaX: number, deltaY: number): BiDiSource[] {
  return [{ type: 'wheel', id: 'btool-wheel', actions: [{ type: 'scroll', x: Math.round(x), y: Math.round(y), deltaX: Math.round(deltaX), deltaY: Math.round(deltaY), origin: 'viewport' }] }];
}

export function bidiChord(chord: string): BiDiSource[] {
  const { modifiers, key } = parseChord(chord);
  const actions: Record<string, unknown>[] = [];
  for (const m of modifiers) actions.push({ type: 'keyDown', value: m.wd });
  actions.push({ type: 'keyDown', value: key.wd }, { type: 'keyUp', value: key.wd });
  for (const m of [...modifiers].reverse()) actions.push({ type: 'keyUp', value: m.wd });
  return [{ type: 'key', id: 'btool-keyboard', actions }];
}

/** BiDi types any character directly; newlines and tabs become Enter and Tab. */
export function bidiType(text: string): BiDiSource[] {
  const actions: Record<string, unknown>[] = [];
  for (const ch of text) {
    const value = ch === '\n' || ch === '\r' ? SPECIAL.Enter.wd : ch === '\t' ? SPECIAL.Tab.wd : ch;
    actions.push({ type: 'keyDown', value }, { type: 'keyUp', value });
  }
  return [{ type: 'key', id: 'btool-keyboard', actions }];
}
