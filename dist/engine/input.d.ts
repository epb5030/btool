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
/** Look up one key by name ("Enter", "esc", "F5") or as the single character it types. */
export declare function keyDef(name: string): KeyDef;
/** "Control+Shift+t" -> modifiers [Control, Shift] and key t. "Control++" presses "+". */
export declare function parseChord(chord: string): {
    modifiers: KeyDef[];
    key: KeyDef;
};
export type CdpCall = {
    method: string;
    params: Record<string, unknown>;
};
/** Key presses for a chord: modifiers down, key down/up, modifiers up. */
export declare function cdpChord(chord: string): CdpCall[];
/**
 * Typing text key by key. Characters a US keyboard can't produce (accents, CJK, emoji)
 * go through Input.insertText, as an IME would.
 */
export declare function cdpType(text: string): CdpCall[];
export type MouseButton = 'left' | 'right' | 'middle';
export declare function cdpClick(x: number, y: number, button?: MouseButton, clickCount?: number): CdpCall[];
export declare function cdpHover(x: number, y: number): CdpCall[];
export declare function cdpWheel(x: number, y: number, deltaX: number, deltaY: number): CdpCall[];
export type BiDiSource = Record<string, unknown>;
export declare function bidiClick(x: number, y: number, button?: MouseButton, clickCount?: number): BiDiSource[];
export declare function bidiHover(x: number, y: number): BiDiSource[];
export declare function bidiWheel(x: number, y: number, deltaX: number, deltaY: number): BiDiSource[];
export declare function bidiChord(chord: string): BiDiSource[];
/** BiDi types any character directly; newlines and tabs become Enter and Tab. */
export declare function bidiType(text: string): BiDiSource[];
