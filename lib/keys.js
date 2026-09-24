// USB HID keyboard usages (page 0x07). Shared by the server (API key names) and the
// browser viewer (KeyboardEvent.code), so it must stay free of Node imports.

export const CODE_TO_USAGE = (() => {
  const m = {};
  for (let i = 0; i < 26; i++) m[`Key${String.fromCharCode(65 + i)}`] = 0x04 + i;
  for (let i = 1; i <= 9; i++) m[`Digit${i}`] = 0x1e + i - 1;
  m.Digit0 = 0x27;
  Object.assign(m, {
    Enter: 0x28, Escape: 0x29, Backspace: 0x2a, Tab: 0x2b, Space: 0x2c, Minus: 0x2d, Equal: 0x2e,
    BracketLeft: 0x2f, BracketRight: 0x30, Backslash: 0x31, Semicolon: 0x33, Quote: 0x34,
    Backquote: 0x35, Comma: 0x36, Period: 0x37, Slash: 0x38, CapsLock: 0x39, IntlBackslash: 0x64,
    PrintScreen: 0x46, ScrollLock: 0x47, Pause: 0x48, Insert: 0x49, Home: 0x4a, PageUp: 0x4b,
    Delete: 0x4c, End: 0x4d, PageDown: 0x4e, ArrowRight: 0x4f, ArrowLeft: 0x50, ArrowDown: 0x51,
    ArrowUp: 0x52, NumpadEnter: 0x58,
    ControlLeft: 0xe0, ShiftLeft: 0xe1, AltLeft: 0xe2, MetaLeft: 0xe3,
    ControlRight: 0xe4, ShiftRight: 0xe5, AltRight: 0xe6, MetaRight: 0xe7,
  });
  for (let i = 1; i <= 12; i++) m[`F${i}`] = 0x3a + i - 1;
  for (let i = 1; i <= 9; i++) m[`Numpad${i}`] = 0x59 + i - 1;
  m.Numpad0 = 0x62;
  return m;
})();

export const MODIFIER_USAGE = { cmd: 0xe3, command: 0xe3, meta: 0xe3, shift: 0xe1, alt: 0xe2, option: 0xe2, opt: 0xe2, ctrl: 0xe0, control: 0xe0 };

const NAME_ALIASES = {
  return: 'Enter', enter: 'Enter', esc: 'Escape', escape: 'Escape', backspace: 'Backspace',
  delete: 'Backspace', del: 'Backspace', forwarddelete: 'Delete', tab: 'Tab', space: 'Space',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown',
};

/** "Enter", "a", "7", "F5", "ArrowUp", or a raw usage number -> HID usage. */
export function usageForKeyName(name) {
  if (typeof name === 'number') return name;
  const s = String(name).trim();
  if (/^0x[0-9a-f]+$/i.test(s)) return parseInt(s, 16);
  if (CODE_TO_USAGE[s]) return CODE_TO_USAGE[s];
  const alias = NAME_ALIASES[s.toLowerCase()];
  if (alias) return CODE_TO_USAGE[alias];
  if (/^[a-z]$/i.test(s)) return CODE_TO_USAGE[`Key${s.toUpperCase()}`];
  if (/^[0-9]$/.test(s)) return CODE_TO_USAGE[`Digit${s}`];
  if (/^f([1-9]|1[0-2])$/i.test(s)) return CODE_TO_USAGE[s.toUpperCase()];
  return null;
}

export function usageForModifier(name) {
  return MODIFIER_USAGE[String(name).toLowerCase()] ?? null;
}
