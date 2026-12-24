import { h, clear, toast, beep, modal, state } from './util.js';
import { icon } from './icons.js';
import { pushScanHandler, toLatinTracking } from './hid.js';
import { saveFile } from './files.js';
import { labelsToPdf } from './pdf.js';
import { bluetoothPrintSupported, connectPrinter, disconnectPrinter, printerName, sendToPrinter, canvasToEscPos, ESC_INIT, feed } from './printer.js';

// The barcode engine (bwip-js, ~1 MB) is loaded only when this page is opened.
let loading;
function loadBwip() {
  if (window.bwipjs) return Promise.resolve(window.bwipjs);
  loading = loading || new Promise((res, rej) => {
    const s = document.createElement('script'); s.src = '/vendor/bwip-js-min.js';
    s.onload = () => res(window.bwipjs); s.onerror = () => { loading = null; rej(new Error('تعذر تحميل مكتبة الباركود')); };
    document.head.append(s);
  });
  return loading;
}

const SIZES = { 58: 384, 80: 576 }; // printable dots at 203 dpi
const isNativeApp = () => !!window.Capacitor?.isNativePlatform?.();
const validTn = (s) => /^[\x21-\x7e]{3,64}$/.test(s);

export async function makeLabelCanvas(bw, tracking, { type = 'both', widthDots = 384 } = {}) {
  const pad = 12, W = widthDots;
  const parts = [];
  if (type === 'code128' || type === 'both') {
    const c = document.createElement('canvas');
    bw.toCanvas(c, { bcid: 'code128', text: tracking, scale: 3, height: 14, includetext: false, paddingwidth: 4 });
    parts.push(c);
  }
  if (type === 'qr' || type === 'both') {
    const c = document.createElement('canvas');
    bw.toCanvas(c, { bcid: 'qrcode', text: tracking, scale: 6, eclevel: 'M' });
    parts.push(c);
  }
  const fitW = (c, maxW, maxH) => { const k = Math.min(maxW / c.width, maxH / c.height, 4); return [Math.floor(c.width * k), Math.floor(c.height * k)]; };
  const sizes = parts.map((c, i) => (parts.length === 2 && i === 1 ? fitW(c, W * 0.45, W * 0.45) : fitW(c, W - 2 * pad, c === parts[0] && type !== 'qr' ? 120 : W * 0.6)));
  const textH = 40;
  const H = pad + sizes.reduce((a, [, hh]) => a + hh + pad, 0) + textH + pad;
  const out = document.createElement('canvas'); out.width = W; out.height = H;
  const g = out.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, W, H); g.imageSmoothingEnabled = false;
  let y = pad;
  parts.forEach((c, i) => { const [w, hh] = sizes[i]; g.drawImage(c, Math.floor((W - w) / 2), y, w, hh); y += hh + pad; });
  g.fillStyle = '#000'; g.textAlign = 'center'; g.textBaseline = 'top';
  let fs = 30; g.font = `bold ${fs}px monospace`;
  while (g.measureText(tracking).width > W - 2 * pad && fs > 14) { fs -= 2; g.font = `bold ${fs}px monospace`; }
  g.fillText(tracking, W / 2, y + 4);
  return out;
}

export async function labelsView(root) {
  let items = []; try { items = JSON.parse(sessionStorage.getItem('cp_label_queue') || '[]'); } catch { items = []; }
  let type = localStorage.getItem('cp_label_type') || 'both';
  let size = +(localStorage.getItem('cp_label_size') || 58);
  const save = () => sessionStorage.setItem('cp_label_queue', JSON.stringify(items));
  const preview = h('div', { class: 'labels-preview' });
  const status = h('div', { class: 'muted' });
  const count = h('span', { class: 'badge' });
  const add = (raw) => {
    let added = 0;
    for (const t of String(raw).split(/[\s,;]+/).map((x) => toLatinTracking(x).trim()).filter(Boolean)) {
      if (!validTn(t)) { toast(`رقم غير صالح: ${t}`, 'err'); continue; }
      if (!items.includes(t)) { items.push(t); added++; }
    }
    save(); paint(); return added;
  };
  const paste = h('textarea', { class: 'input mono', rows: '4', dir: 'ltr', placeholder: 'أرقام التتبع (سطر لكل رقم)، أو امسح بقارئ البلوتوث' });
  const chips = (opts, cur, set) => h('div', { class: 'chips' }, opts.map(([v, l]) => h('button', { type: 'button', class: `chip ${String(v) === String(cur) ? 'on' : ''}`, onClick: () => set(v) }, l)));
  const optBox = h('div');
  const paintOpts = () => clear(optBox).append(
    chips([['both', 'باركود + QR'], ['code128', 'باركود Code 128'], ['qr', 'QR فقط']], type, (v) => { type = v; localStorage.setItem('cp_label_type', v); paintOpts(); paint(); }),
    chips([[58, 'ورق 58 مم'], [80, 'ورق 80 مم']], size, (v) => { size = v; localStorage.setItem('cp_label_size', v); paintOpts(); paint(); }));

  let paintSeq = 0;
  async function paint() {
    count.textContent = String(items.length);
    const seq = ++paintSeq;
    clear(preview);
    if (!items.length) { preview.append(h('p', { class: 'muted center' }, 'لا توجد ملصقات بعد')); return; }
    let bw; try { bw = await loadBwip(); } catch (e) { preview.append(h('div', { class: 'notice bad' }, e.message)); return; }
    for (const t of items) {
      if (seq !== paintSeq) return;
      try {
        const c = await makeLabelCanvas(bw, t, { type, widthDots: SIZES[size] });
        preview.append(h('div', { class: 'label-card' }, h('img', { src: c.toDataURL('image/png'), alt: t, style: `width:${size}mm;max-width:100%` }),
          h('button', { class: 'btn small', onClick: () => { items = items.filter((x) => x !== t); save(); paint(); } }, '✕')));
      } catch (e) { preview.append(h('div', { class: 'notice bad' }, `${t}: ${e.message}`)); }
    }
  }

  const btBtn = h('button', { class: 'btn big primary', onClick: async () => {
    if (!items.length) return toast('أضف أرقام تتبع أولاً', 'warn');
    btBtn.disabled = true;
    try {
      status.textContent = 'جارٍ الاتصال بالطابعة…';
      await connectPrinter();
      const bw = await loadBwip();
      let n = 0;
      for (const t of items) {
        status.textContent = `طباعة ${++n} من ${items.length} على ${printerName()}…`;
        const c = await makeLabelCanvas(bw, t, { type, widthDots: SIZES[size] });
        await sendToPrinter([ESC_INIT, canvasToEscPos(c), feed(3)]);
      }
      status.textContent = `تمت طباعة ${n} ملصق على ${printerName()}`; beep('ok');
    } catch (e) {
      status.textContent = '';
      if (e?.name === 'NotFoundError' || /cancel/i.test(e?.message || '')) toast('لم يتم اختيار طابعة', 'warn');
      else toast(`فشل الطباعة: ${e.message || e}`, 'err', 6000);
    } finally { btBtn.disabled = false; }
  } }, '📶 طباعة عبر طابعة بلوتوث');

  const sysBtn = h('button', { class: 'btn big', onClick: async () => {
    if (!items.length) return toast('أضف أرقام تتبع أولاً', 'warn');
    const bw = await loadBwip();
    if (isNativeApp()) { // the Android WebView cannot print: build a PDF (one label per page) and share it to the print service / RawBT
      const canvases = []; for (const t of items) canvases.push(await makeLabelCanvas(bw, t, { type, widthDots: SIZES[size] }));
      await saveFile(`labels-${size}mm.pdf`, labelsToPdf(canvases, size), 'application/pdf'); return;
    }
    const sheet = h('div', { class: 'print-sheet' });
    for (const t of items) sheet.append(h('img', { src: (await makeLabelCanvas(bw, t, { type, widthDots: SIZES[size] })).toDataURL('image/png'), style: `width:${size - 6}mm` }));
    const st = h('style', null, `@page { size: ${size}mm auto; margin: 3mm; }`);
    document.body.append(sheet, st); document.body.classList.add('printing-labels');
    const done = () => { sheet.remove(); st.remove(); document.body.classList.remove('printing-labels'); };
    window.addEventListener('afterprint', done, { once: true });
    window.print(); setTimeout(done, 60000);
  } }, isNativeApp() ? '📄 ملف PDF للملصقات (للطباعة أو المشاركة)' : '🖨 طباعة عبر النظام (Wi-Fi / USB)');

  root.append(h('h2', null, 'طباعة ملصقات الطرود'), h('div', { class: 'notice' }, '📶 قارئ البلوتوث جاهز: امسح أي باركود ليُضاف إلى القائمة.'),
    optBox, paste,
    h('div', { class: 'row gap wrap' }, h('button', { class: 'btn primary', onClick: () => { const n = add(paste.value); paste.value = ''; toast(`أضيف ${n} رقم`, 'ok'); } }, 'إضافة'),
      h('button', { class: 'btn', onClick: () => { items = []; save(); paint(); } }, 'مسح القائمة'),
      printerName() ? h('button', { class: 'btn', onClick: () => { disconnectPrinter(); toast('تم قطع الاتصال بالطابعة'); } }, `قطع الاتصال (${printerName()})`) : null),
    h('div', { class: 'row gap' }, h('h3', null, 'الملصقات'), count),
    bluetoothPrintSupported() ? btBtn : h('div', { class: 'notice warn' }, 'البلوتوث غير مدعوم في هذا المتصفح. استخدم تطبيق Chemsou Prime (APK) أو Chrome على أندرويد.'),
    sysBtn, status,
    h('p', { class: 'muted small' }, 'تدعم الطباعة عبر البلوتوث الطابعات الحرارية التي تعمل بـ Bluetooth LE وأوامر ESC/POS. الطابعات التي تعمل بالبلوتوث الكلاسيكي فقط: استخدم «طباعة عبر النظام» مع تطبيق RawBT.'),
    preview);
  paintOpts(); paint();
  const release = pushScanHandler((code) => { const t = toLatinTracking(code); if (add(t)) { beep('ok'); toast(`أضيف ${t}`, 'ok'); } else beep('dup'); });
  return { dispose: release };
}

// ---------- show / export the barcode of one parcel ----------
const canvasBlob = (c) => new Promise((res) => c.toBlob(res, 'image/png'));
const safeName = (t) => t.replace(/[^A-Za-z0-9._-]/g, '_');
/** Large barcode + QR of a parcel on screen (can be scanned from the phone), saved as an image, or sent to label printing. */
export async function showBarcode(tracking) {
  let bw; try { bw = await loadBwip(); } catch (e) { toast(e.message, 'err'); return; }
  let type = localStorage.getItem('cp_barcode_view') || 'code128';
  const img = h('img', { class: 'barcode-img', alt: tracking });
  const draw = async () => { try { img.src = (await makeLabelCanvas(bw, tracking, { type, widthDots: 576 })).toDataURL('image/png'); } catch (e) { toast(e.message, 'err'); } };
  const tabs = h('div', { class: 'chips' });
  const paintTabs = () => clear(tabs).append(...[['code128', 'باركود'], ['qr', 'QR'], ['both', 'الاثنان']].map(([v, l]) =>
    h('button', { type: 'button', class: `chip ${v === type ? 'on' : ''}`, onClick: () => { type = v; localStorage.setItem('cp_barcode_view', v); paintTabs(); draw(); } }, l)));
  paintTabs(); await draw();
  const actions = [{ label: 'حفظ الصورة', value: 'png', cls: 'primary' }];
  if (state.user?.role === 'ADMIN') actions.push({ label: 'طباعة ملصق', value: 'print' });
  actions.push({ label: 'إغلاق', value: null });
  // keep the screen bright enough to scan it from another phone/scanner: white card regardless of the dark theme
  const v = await modal('باركود الطرد', h('div', { class: 'barcode-box' }, tabs, h('div', { class: 'barcode-paper' }, img), h('p', { class: 'muted small' }, 'يمكن مسحه مباشرة من الشاشة بقارئ أو بكاميرا هاتف آخر.')), actions, { cls: 'barcode-sheet' });
  if (v === 'png') {
    const c = await makeLabelCanvas(bw, tracking, { type, widthDots: 576 });
    await saveFile(`barcode-${safeName(tracking)}.png`, await canvasBlob(c), 'image/png');
  } else if (v === 'print') { sessionStorage.setItem('cp_label_queue', JSON.stringify([tracking])); location.hash = '#/labels'; }
}
export const barcodeButton = (tracking, cls = 'btn') => h('button', { class: cls, type: 'button', onClick: () => showBarcode(tracking) }, icon('barcode'), 'عرض الباركود');
