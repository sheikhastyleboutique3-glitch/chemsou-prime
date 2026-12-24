import { beep } from './util.js';
// Hardware barcode / QR scanners (Bluetooth or USB) in "keyboard" (HID) mode type the code very fast and end with Enter.
// This module captures such bursts anywhere on the page (when no text field is focused) and hands the code to the
// active screen. When a text field IS focused, the scanner simply types into it and Enter submits the form as usual.

// Arabic (101) keyboard layout -> US key, so a phone whose keyboard language is Arabic still yields the printed code.
const AR = { 'ض': 'q', 'ص': 'w', 'ث': 'e', 'ق': 'r', 'ف': 't', 'غ': 'y', 'ع': 'u', 'ه': 'i', 'خ': 'o', 'ح': 'p', 'ج': '[', 'د': ']',
  'ش': 'a', 'س': 's', 'ي': 'd', 'ب': 'f', 'ل': 'g', 'ا': 'h', 'ت': 'j', 'ن': 'k', 'م': 'l', 'ك': ';', 'ط': "'",
  'ئ': 'z', 'ء': 'x', 'ؤ': 'c', 'ر': 'v', 'ى': 'n', 'ة': 'm', 'و': ',', 'ز': '.', 'ظ': '/', 'ذ': '`', 'لا': 'b' };
export function toLatinTracking(s) {
  return String(s ?? '').replace(/لا/g, 'b').replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x06f0)).replace(/./g, (c) => AR[c] ?? c);
}

// Character from the PHYSICAL key (e.code). Scanners send US key positions, so this is correct even when the phone's
// keyboard language is Arabic or French AZERTY (where e.key would give Arabic letters, or "&" instead of "1").
function keyChar(e) {
  const c = e.code || '';
  let m;
  if ((m = /^Key([A-Z])$/.exec(c))) { const caps = e.getModifierState?.('CapsLock'); return e.shiftKey !== !!caps ? m[1] : m[1].toLowerCase(); }
  if ((m = /^(?:Digit|Numpad)(\d)$/.exec(c)) && (!e.shiftKey || c.startsWith('Numpad'))) return m[1];
  const map = { Minus: '-', NumpadSubtract: '-', Period: '.', NumpadDecimal: '.', Slash: '/', NumpadDivide: '/', Equal: '=', Backslash: '\\' };
  if (map[c] && !e.shiftKey) return map[c];
  if (e.key && e.key.length === 1 && /[\x21-\x7e]/.test(e.key)) return e.key;
  if (e.key && e.key.length === 1) return toLatinTracking(e.key);
  return '';
}

const stack = [];
// While a page is still loading (slow connection) its scan handler is not there yet: scans are held and handed to the
// page as soon as it is ready, instead of being lost silently.
let holding = false; const held = [];
export function holdScans(on) { holding = on; if (!on) held.length = 0; }
export function pushScanHandler(fn) {
  stack.push(fn);
  if (held.length) { const list = held.splice(0); setTimeout(() => list.forEach((c) => fn(c)), 0); }
  return () => { const i = stack.lastIndexOf(fn); if (i >= 0) stack.splice(i, 1); };
}
export function resetScanHandlers() { stack.length = 0; }
export const hasScanHandler = () => stack.length > 0;

const MAX_GAP_MS = 50; // a person cannot type this fast; scanners send ~1-15 ms per character
let buf = '', last = 0;
function isField(t) { return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable); }

document.addEventListener('keydown', (e) => {
  if ((!stack.length && !holding) || e.ctrlKey || e.altKey || e.metaKey || isField(e.target)) { buf = ''; return; }
  const now = performance.now();
  if (now - last > MAX_GAP_MS) buf = '';
  last = now;
  if (e.key === 'Enter' || e.key === 'Tab') {
    const code = buf.trim(); buf = '';
    if (code.length >= 3) { e.preventDefault(); if (stack.length) stack[stack.length - 1](code); else if (held.length < 50) { held.push(code); beep('tick'); } }
    return;
  }
  const ch = keyChar(e);
  if (ch) buf += ch;
}, true);
