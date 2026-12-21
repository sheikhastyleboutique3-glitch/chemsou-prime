import { h, toast } from './util.js';

// Saving / sharing generated files (CSV, PDF).
// - Browser (Chrome): normal download.
// - Android APK: the WebView cannot download blob: links or print, so the file is written to the app's cache with the
//   native Filesystem plugin and Android's share sheet opens (save to Drive / Downloads, WhatsApp, email, ...).

const native = () => (window.Capacitor?.isNativePlatform?.() ? window.Capacitor.Plugins : null);

function toBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/** data: string | Blob | Uint8Array. Resolves true when the file was handed over to the user. */
export async function saveFile(filename, data, mime = 'application/octet-stream') {
  const blob = data instanceof Blob ? data : new Blob([data], { type: mime });
  const P = native();
  if (P) {
    if (!P.Filesystem || !P.Share) { toast('حدّث التطبيق إلى آخر إصدار لتصدير الملفات (الإعدادات ← الإصدار والتحديثات)', 'warn', 7000); return false; }
    try {
      const written = await P.Filesystem.writeFile({ path: `exports/${filename}`, data: await toBase64(blob), directory: 'CACHE', recursive: true });
      await P.Share.share({ title: filename, dialogTitle: filename, files: [written.uri] });
      return true;
    } catch (e) {
      if (/cancel/i.test(e?.message || '')) return false; // user closed the share sheet
      toast(`تعذر حفظ الملف: ${e?.message || e}`, 'err', 6000); return false;
    }
  }
  const a = h('a', { href: URL.createObjectURL(blob), download: filename });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  return true;
}
