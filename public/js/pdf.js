// Real PDF files generated in the browser / WebView (no print dialog, no external library).
// Pages are drawn with the canvas 2D API, so the phone's own fonts shape the Arabic text correctly (right-to-left,
// joined letters, mixed Arabic + tracking numbers), then packed as JPEG images into a standard multi-page A4 PDF.
// Trade-off: the text in the PDF is an image (not selectable); CSV is the machine-readable export.

const W = 1240, H = 1754, M = 64;             // A4 at 150 dpi
const FONT = '"Noto Naskh Arabic", "Noto Sans Arabic", "Segoe UI", Tahoma, Roboto, Arial, sans-serif';
const hasArabic = (s) => /[\u0600-\u06FF]/.test(s);

class Doc {
  constructor(title, subtitle) { this.title = title; this.subtitle = subtitle; this.pages = []; this.newPage(); }
  newPage() {
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, W, H); g.textBaseline = 'alphabetic';
    this.pages.push(c); this.g = g; this.y = M;
    // page header
    this.text(this.title, W - M, this.y + 34, { size: 40, bold: true, color: '#0f766e' });
    this.text('Chemsou Prime', M, this.y + 34, { size: 26, color: '#64748b', align: 'left', ltr: true });
    this.y += 56;
    if (this.subtitle) { this.text(this.subtitle, W - M, this.y + 22, { size: 24, color: '#475569' }); this.y += 38; }
    g.strokeStyle = '#cbd5e1'; g.lineWidth = 2; g.beginPath(); g.moveTo(M, this.y); g.lineTo(W - M, this.y); g.stroke(); this.y += 22;
  }
  // wrap text into lines that fit maxWidth (by words; a single long word is cut)
  wrap(t, maxWidth, size, bold) {
    const g = this.g; g.font = `${bold ? 'bold ' : ''}${size}px ${FONT}`; const lines = []; let cur = '';
    for (const w of String(t ?? '').split(/\s+/).filter(Boolean)) { const next = cur ? `${cur} ${w}` : w; if (g.measureText(next).width <= maxWidth || !cur) cur = next; else { lines.push(cur); cur = w; } }
    if (cur) lines.push(cur); return lines.length ? lines : [''];
  }
  text(t, x, y, { size = 26, bold = false, color = '#0f172a', align = 'right', maxWidth = 0, ltr = false } = {}) {
    const g = this.g; t = isolateDates(String(t ?? ''));
    g.font = `${bold ? 'bold ' : ''}${size}px ${FONT}`; g.fillStyle = color;
    g.direction = ltr || !hasArabic(t) ? 'ltr' : 'rtl'; g.textAlign = align;
    if (maxWidth && g.measureText(t).width > maxWidth) { while (t.length > 1 && g.measureText(`${t}…`).width > maxWidth) t = t.slice(0, -1); t += '…'; }
    g.fillText(t, x, y);
  }
  ensure(h) { if (this.y + h > H - M - 40) this.newPage(); }
  heading(t) { this.ensure(90); this.y += 14; this.text(t, W - M, this.y + 30, { size: 32, bold: true }); this.y += 52; }
  note(t, color = '#475569') { const lines = this.wrap(isolateDates(t), W - 2 * M, 24, false); this.ensure(lines.length * 36 + 8); for (const l of lines) { this.text(l, W - M, this.y + 24, { size: 24, color }); this.y += 36; } this.y += 4; }
  /** head: string[], rows: any[][], opts: { weights, total (last row is a total), maxRows } — first column at the RIGHT (RTL). */
  table(head, rows, { weights, total = false, maxRows = 0, size = 24 } = {}) {
    const wts = weights || head.map(() => 1); const sum = wts.reduce((a, b) => a + b, 0); const full = W - 2 * M;
    const widths = wts.map((w) => (w / sum) * full); const rh = 46; const pad = 12;
    const rights = []; let x = W - M; for (const w of widths) { rights.push(x); x -= w; }
    const headLines = head.map((c, i) => this.wrap(c, widths[i] - 2 * pad, size, true)); const headRows = Math.min(3, Math.max(...headLines.map((l) => l.length)));
    const drawRow = (cells, o) => {
      const g = this.g; const top = this.y; const rowH = o.head ? 14 + headRows * (size + 10) : rh;
      if (o.bg) { g.fillStyle = o.bg; g.fillRect(M, top, full, rowH); }
      g.strokeStyle = '#e2e8f0'; g.lineWidth = 1.5; g.strokeRect(M, top, full, rowH);
      cells.forEach((c, i) => { const s = String(c ?? ''); const isNum = /^[\d.,:\/\- ]+$/.test(s) && i > 0;
        if (o.head) { headLines[i].slice(0, 3).forEach((l, k) => this.text(l, isNum || i > 0 ? rights[i] - widths[i] / 2 : rights[i] - pad, top + 8 + (k + 1) * (size + 10) - 6, { size, bold: true, align: i > 0 ? 'center' : 'right' })); return; }
        this.text(s, isNum ? rights[i] - widths[i] / 2 : rights[i] - pad, top + 32, { size, bold: o.bold, color: o.color, align: isNum ? 'center' : 'right', maxWidth: widths[i] - 2 * pad }); });
      this.y += rowH;
    };
    const head$ = () => drawRow(head, { bg: '#e8eef3', bold: true, head: true });
    this.ensure(rh * 3); head$();
    const shown = maxRows && rows.length > maxRows + (total ? 1 : 0) ? rows.slice(0, maxRows) : rows;
    shown.forEach((r, i) => { if (this.y + rh > H - M - 40) { this.newPage(); head$(); } const isTotal = total && i === shown.length - 1; drawRow(r, { bg: isTotal ? '#e8eef3' : i % 2 ? '#f8fafc' : null, bold: isTotal }); });
    if (shown.length < rows.length) this.note(`… و${rows.length - shown.length} صفاً آخر غير معروض هنا. استعمل ملف CSV للقائمة الكاملة.`, '#b45309');
    this.y += 16;
  }
  finish(footer) {
    const n = this.pages.length;
    this.pages.forEach((c, i) => { this.g = c.getContext('2d'); this.text(`${footer}`, M, H - M + 24, { size: 22, color: '#94a3b8', align: 'left', ltr: false }); this.text(`${i + 1} / ${n}`, W - M, H - M + 24, { size: 22, color: '#94a3b8' }); });
    return this.pages;
  }
}

// Dates like 21/12/2026, 01:37 must keep their order inside right-to-left text (isolate = LRI ... PDI).
const isolateDates = (s) => s.replace(/\d{2}\/\d{2}\/\d{4}, \d{2}:\d{2}(?::\d{2})?/g, (m) => `\u2066${m}\u2069`);
function dataUrlBytes(url) { const b = atob(url.split(',')[1]); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; }

/** Packs JPEG pages (full-page images) into a PDF. Exported for tests. */
export function jpegPagesToPdf(jpegs, wPx, hPx, { pw = 595.28, sizes = null } = {}) {
  const enc = new TextEncoder(); const parts = []; const offsets = []; let len = 0;
  const push = (u8) => { parts.push(u8); len += u8.length; };
  const str = (s) => push(enc.encode(s));
  const obj = (n, body) => { offsets[n] = len; str(`${n} 0 obj\n${body}\nendobj\n`); };
  const k = jpegs.length; const dims = (i) => { const [w, h] = sizes ? sizes[i] : [wPx, hPx]; return [pw, +(pw * h / w).toFixed(2), w, h]; };
  str('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Count ${k} /Kids [${jpegs.map((_, i) => `${3 + 3 * i} 0 R`).join(' ')}] >>`);
  jpegs.forEach((jpg, i) => {
    const page = 3 + 3 * i, content = page + 1, img = page + 2; const [, ph, iw, ih] = dims(i);
    obj(page, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Im0 ${img} 0 R >> >> /Contents ${content} 0 R >>`);
    const cs = `q ${pw} 0 0 ${ph} 0 0 cm /Im0 Do Q`; obj(content, `<< /Length ${cs.length} >>\nstream\n${cs}\nendstream`);
    offsets[img] = len; str(`${img} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${iw} /Height ${ih} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`); push(jpg); str('\nendstream\nendobj\n');
  });
  const total = 3 + 3 * k; const xref = len;
  str(`xref\n0 ${total}\n0000000000 65535 f \n`);
  for (let n = 1; n < total; n++) str(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`);
  str(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const out = new Uint8Array(len); let p = 0; for (const u of parts) { out.set(u, p); p += u.length; }
  return out;
}

/** Label sheet: one label per page, page width = paper width (e.g. 58 mm), height follows each label. canvases: HTMLCanvasElement[] */
export function labelsToPdf(canvases, widthMm) {
  const jpegs = canvases.map((c) => dataUrlBytes(c.toDataURL('image/jpeg', 0.92)));
  return new Blob([jpegPagesToPdf(jpegs, 0, 0, { pw: +(widthMm / 25.4 * 72).toFixed(2), sizes: canvases.map((c) => [c.width, c.height]) })], { type: 'application/pdf' });
}

/** blocks: [{ type: 'heading'|'note'|'table', ... }] -> Blob (application/pdf) */
export async function buildPdf({ title, subtitle, blocks, footer }) {
  if (document.fonts?.ready) await document.fonts.ready;
  const d = new Doc(title, subtitle);
  for (const b of blocks) {
    if (b.type === 'heading') d.heading(b.text);
    else if (b.type === 'note') d.note(b.text, b.color);
    else if (b.type === 'table') d.table(b.head, b.rows, b);
  }
  const pages = d.finish(footer || '');
  const jpegs = pages.map((c) => dataUrlBytes(c.toDataURL('image/jpeg', 0.88)));
  return new Blob([jpegPagesToPdf(jpegs, W, H)], { type: 'application/pdf' });
}
