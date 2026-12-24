import { state } from './util.js';

export class ApiError extends Error { constructor(status, code, message, data) { super(message); this.status = status; this.code = code; this.data = data; } }
export class NetError extends Error { constructor() { super('لا يوجد اتصال بالخادم'); } }
/** No answer in time (very slow connection). The server MAY have done it: rescanning shows the real state. */
export class SlowError extends Error { constructor() { super('الاتصال بطيء جداً: لم يصل الرد. أعد المسح للتأكد'); } }

let onUnauthorized = () => {};
export const setUnauthorizedHandler = (fn) => { onUnauthorized = fn; };

export async function api(method, url, body, { timeout = 0 } = {}) {
  let res; const ac = timeout ? new AbortController() : null; const timer = ac && setTimeout(() => ac.abort(), timeout);
  try {
    res = await fetch(url, { method, credentials: 'same-origin', headers: body !== undefined ? { 'Content-Type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined, signal: ac?.signal });
  } catch { clearTimeout(timer); if (ac?.signal.aborted) throw new SlowError(); setOnline(false); throw new NetError(); }
  clearTimeout(timer);
  setOnline(true);
  const text = await res.text();
  let data = null; try { data = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  if (!res.ok) {
    if (res.status === 401 && !url.includes('/auth/login')) onUnauthorized();
    const e = data?.error || {};
    throw new ApiError(res.status, e.code || 'ERROR', e.message || `خطأ ${res.status}`, e);
  }
  return data;
}
export const get = (u, o) => api('GET', u, undefined, o);
export const post = (u, b = {}, o) => api('POST', u, b, o);
/** Time limit for one scan request (a scan must answer quickly or say so). */
export const SCAN_TIMEOUT = () => +localStorage.getItem('cp_scan_timeout_ms') || 20000;
export const patch = (u, b = {}) => api('PATCH', u, b);
export const put = (u, b = {}) => api('PUT', u, b);

// ---- connectivity ----
const listeners = new Set();
export const onConnectivity = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
export function setOnline(v) { if (state.online !== v) { state.online = v; listeners.forEach((f) => f(v)); } }
window.addEventListener('online', () => { setOnline(true); flushQueue(); });
window.addEventListener('offline', () => setOnline(false));

// ---- realtime ----
let es; const rtListeners = new Set();
export const onRealtime = (fn) => { rtListeners.add(fn); return () => rtListeners.delete(fn); };
export function startRealtime() {
  stopRealtime();
  es = new EventSource('/api/stream');
  es.onmessage = (m) => { try { const d = JSON.parse(m.data); rtListeners.forEach((f) => f(d)); } catch { /* ignore */ } };
  es.onopen = () => { setOnline(true); flushQueue(); rtListeners.forEach((f) => f({ type: 'reconnected' })); };
  es.onerror = () => { if (!navigator.onLine) setOnline(false); };
}
export function stopRealtime() { es?.close(); es = null; }

// ---- offline action queue (distributors only) ----
// Actions are stored with a client-generated idempotency key. They are NOT shown as saved until the server accepts them;
// the server re-validates ownership and status on sync, so an offline scan can never bypass those rules.
const QKEY = 'cp_queue', RKEY = 'cp_rejected';
const read = (k) => { try { return JSON.parse(localStorage.getItem(k) || '[]'); } catch { return []; } };
const write = (k, v) => localStorage.setItem(k, JSON.stringify(v));
export const queued = () => read(QKEY).filter((x) => x.userId === state.user?.id);
export const rejected = () => read(RKEY).filter((x) => x.userId === state.user?.id);
export const clearRejected = () => write(RKEY, read(RKEY).filter((x) => x.userId !== state.user?.id));
export const newOpKey = () => `${state.user?.id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const qListeners = new Set();
export const onQueueChange = (fn) => { qListeners.add(fn); return () => qListeners.delete(fn); };
const qChanged = () => qListeners.forEach((f) => f());

export function enqueue(item) { write(QKEY, [...read(QKEY), { ...item, userId: state.user.id, queuedAt: new Date().toISOString() }]); qChanged(); }

let flushing = false;
export async function flushQueue() {
  if (flushing || !state.user || state.user.role !== 'DISTRIBUTOR') return;
  flushing = true;
  try {
    for (;;) {
      const item = read(QKEY).find((x) => x.userId === state.user.id);
      if (!item) break;
      try {
        await post(`/api/my/parcels/${encodeURIComponent(item.tracking)}/action`, { action: item.action, note: item.note, opKey: item.opKey, clientTime: item.queuedAt });
      } catch (e) {
        if (e instanceof NetError || (e instanceof ApiError && e.status === 401)) break; // keep for later
        write(RKEY, [...read(RKEY), { ...item, reason: e.message, rejectedAt: new Date().toISOString() }]);
      }
      write(QKEY, read(QKEY).filter((x) => x.opKey !== item.opKey));
      qChanged();
    }
  } finally { flushing = false; qChanged(); }
}

// Cache of the distributor's own parcels, used only to display a parcel while offline.
export const cacheParcels = (list) => { try { localStorage.setItem(`cp_cache_${state.user.id}`, JSON.stringify(list)); } catch { /* quota */ } };
export const cachedParcels = () => { try { return JSON.parse(localStorage.getItem(`cp_cache_${state.user.id}`) || '[]'); } catch { return []; } };
export function wipeLocalUserData() { for (const k of Object.keys(localStorage)) if (k.startsWith('cp_cache_')) localStorage.removeItem(k); }
