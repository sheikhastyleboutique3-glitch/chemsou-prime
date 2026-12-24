import { toast, beep } from './util.js';

// Scan guard for one screen. A scanner (camera or Bluetooth) can send the same code again while the first request is
// still travelling on a slow connection; without this the parcel was sent twice and shown twice.
// - the same code while it is still being sent: refused at once (no second request), short "duplicate" sound;
// - the same code just finished (ok / duplicate) within `recentMs`: refused at once as "just scanned";
// - a code that failed can be rescanned immediately;
// - every accepted scan gives an instant short tick (so the user knows it was read) and, if the server is slow,
//   a "sending…" notice; different codes go out in parallel.
export function scanGuard(process, { recentMs = 5000 } = {}) {
  const pending = new Map(); const recent = new Map();
  const key = (c) => String(c).trim().toUpperCase();
  const guarded = async (code, ...rest) => {
    const k = key(code); const now = Date.now();
    if (pending.has(k)) return { kind: 'dup', message: 'قيد الإرسال — لا تُعِد المسح', local: true };
    const r0 = recent.get(k);
    if (r0 && now - r0 < recentMs) return { kind: 'dup', message: 'مُسح للتو', local: true };
    beep('tick');
    const slow = setTimeout(() => toast(`⏳ ${code}: جارٍ الإرسال… (الاتصال بطيء)`, 'info', 2500), 1200);
    const p = (async () => process(code, ...rest))();
    pending.set(k, p);
    try {
      const r = await p;
      if (r && r.kind !== 'err' && !r.again) recent.set(k, Date.now()); else recent.delete(k); // again: the user may rescan at once
      return r;
    } finally { clearTimeout(slow); pending.delete(k); }
  };
  guarded.pendingCount = () => pending.size;
  return guarded;
}
