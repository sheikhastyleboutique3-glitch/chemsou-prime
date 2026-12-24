import { h, beep, toast, trapBack } from './util.js';
import { pushScanHandler, toLatinTracking } from './hid.js';

// Real camera scanner (rear camera) built on html5-qrcode (vendored in /vendor). It uses the browser's native
// BarcodeDetector when present (fast on Android Chrome) and falls back to the bundled ZXing decoder.
function formats() {
  const F = window.Html5QrcodeSupportedFormats || {};
  return ['CODE_128', 'CODE_39', 'CODE_93', 'EAN_13', 'EAN_8', 'UPC_A', 'UPC_E', 'ITF', 'CODABAR', 'QR_CODE', 'DATA_MATRIX', 'PDF_417', 'AZTEC']
    .map((n) => F[n]).filter((v) => v !== undefined);
}

export function cameraErrorMessage(e) {
  const n = e?.name || String(e);
  if (!window.isSecureContext) return 'الكاميرا تتطلب اتصالاً آمناً (HTTPS). افتح التطبيق عبر رابط https.';
  if (/NotAllowed|Permission/i.test(n) || /Permission/i.test(String(e))) return 'تم رفض إذن الكاميرا. فعّل الإذن من إعدادات المتصفح (قفل العنوان ← الأذونات ← الكاميرا) ثم أعد المحاولة.';
  if (/NotFound|Devices/i.test(n) || /camera.*not found|no camera/i.test(String(e))) return 'لم يتم العثور على كاميرا في هذا الجهاز.';
  if (/NotReadable|TrackStart|in use/i.test(n) || /in use/i.test(String(e))) return 'الكاميرا مستخدمة من تطبيق آخر. أغلق التطبيقات الأخرى وأعد المحاولة.';
  return 'تعذر تشغيل الكاميرا: ' + (e?.message || n);
}

/**
 * opts: { title, continuous, extra (Node, live counters), onCode(code) => Promise<{kind:'ok'|'dup'|'err', message}> }
 * Resolves when the scanner is closed. In single mode it closes itself after one decoded code is processed.
 */
export function openScanner({ title = 'سكان الباركود', continuous = false, extra = null, onCode }) {
  return new Promise((resolve) => {
    const regionId = 'scan-region';
    const flash = h('div', { class: 'scan-flash', 'aria-live': 'assertive' });
    const manual = h('input', { class: 'input mono', placeholder: 'أدخل رقم التتبع يدوياً', dir: 'ltr', autocapitalize: 'off', autocomplete: 'off', inputmode: 'text' });
    const torchBtn = h('button', { class: 'btn', type: 'button', hidden: '' }, '🔦 الفلاش');
    const errBox = h('div', { class: 'scan-error', hidden: '' });
    const retry = h('button', { class: 'btn primary', type: 'button', hidden: '' }, 'إعادة المحاولة');
    const ov = h('div', { class: 'scanner-overlay' },
      h('div', { class: 'scanner-bar' }, h('strong', null, title), h('button', { class: 'btn', type: 'button', onClick: () => finish() }, continuous ? 'إنهاء الجلسة' : 'إغلاق')),
      h('div', { class: 'scan-frame' }, h('div', { id: regionId }), h('div', { class: 'scan-guide' }), flash),
      errBox, retry,
      extra,
      h('div', { class: 'scanner-tools' }, torchBtn,
        h('form', { class: 'row gap grow', onSubmit: (e) => { e.preventDefault(); const v = toLatinTracking(manual.value).trim(); if (v) { manual.value = ''; handle(v, true); } } }, manual, h('button', { class: 'btn primary', type: 'submit' }, 'إضافة'))));
    document.body.append(ov);
    document.body.classList.add('no-scroll');

    let qr = null, running = false, busy = false, closed = false, torchOn = false, wake = null;
    const seen = new Map();

    function showFlash(kind, message) {
      flash.className = `scan-flash show ${kind}`; flash.textContent = message;
      clearTimeout(showFlash.t); showFlash.t = setTimeout(() => { flash.className = 'scan-flash'; }, kind === 'ok' ? 1100 : kind === 'wait' ? 25000 : 2200);
    }

    async function handle(code, fromManual = false) {
      if (closed || (busy && !continuous)) return; // continuous: other codes are sent in parallel (onCode guards repeats)
      const now = Date.now();
      if (!fromManual) { // duplicate-scan protection: same code in view is ignored until it leaves the frame for 3s
        const last = seen.get(code); seen.set(code, now);
        if (last && now - last < 3000) return;
      }
      busy = true;
      showFlash('wait', `${code}\nجارٍ الإرسال…`);
      try {
        const r = await onCode(code);
        beep(r.kind); showFlash(r.kind, `${code}\n${r.message}`);
        if (!continuous && r.kind === 'ok') { await new Promise((x) => setTimeout(x, 250)); finish(); } // errors keep the camera open so the user can rescan
      } catch (e) { beep('err'); showFlash('err', e.message || 'خطأ'); }
      finally { busy = false; }
    }

    async function startCamera() {
      errBox.hidden = true; retry.hidden = true;
      if (!navigator.mediaDevices?.getUserMedia || !window.Html5Qrcode) { showError(new Error(window.isSecureContext ? 'المتصفح لا يدعم الكاميرا' : 'insecure')); return; }
      qr = new window.Html5Qrcode(regionId, { formatsToSupport: formats(), verbose: false, experimentalFeatures: { useBarCodeDetectorIfSupported: true } });
      const cfg = { fps: 12, disableFlip: true, qrbox: (w, hh) => ({ width: Math.max(60, Math.floor(w * 0.9)), height: Math.max(60, Math.floor(Math.min(hh * 0.55, w * 0.55))) }) /* library minimum is 50 px */ };
      const onOk = (text) => handle(String(text));
      try {
        try { await qr.start({ facingMode: 'environment' }, { ...cfg, videoConstraints: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } } }, onOk, () => {}); }
        catch (e1) { if (/Permission|NotAllowed|NotFound|NotReadable/i.test(e1?.name || String(e1))) throw e1; await qr.start({ facingMode: 'environment' }, cfg, onOk, () => {}); }
        running = true;
        try { const caps = qr.getRunningTrackCapabilities?.(); if (caps && caps.torch) torchBtn.hidden = false; } catch { /* no torch */ }
        try { wake = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }
      } catch (e) { showError(e); }
    }
    function showError(e) { errBox.textContent = cameraErrorMessage(e); errBox.hidden = false; retry.hidden = false; }
    retry.addEventListener('click', startCamera);
    torchBtn.addEventListener('click', async () => {
      try { torchOn = !torchOn; await qr.applyVideoConstraints({ advanced: [{ torch: torchOn }] }); torchBtn.classList.toggle('primary', torchOn); }
      catch { torchOn = false; toast('الفلاش غير مدعوم على هذا الجهاز', 'err'); }
    });

    const releaseHid = pushScanHandler((code) => handle(toLatinTracking(code), true)); // Bluetooth/USB scanner works while the camera is open
    let releaseBack = trapBack(() => { releaseBack = () => {}; finish(); }); // Android back key closes the camera
    async function finish() {
      if (closed) return; closed = true; releaseHid(); releaseBack();
      try { if (qr && running) await qr.stop(); qr?.clear(); } catch { /* already stopped */ }
      try { await wake?.release(); } catch { /* ignore */ }
      ov.remove(); document.body.classList.remove('no-scroll'); resolve();
    }
    startCamera();
  });
}
