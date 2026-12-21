'use strict';
// Generates the Capacitor config + local fallback pages from SERVER_URL, and (with --patch-manifest)
// adds the camera permission to the generated Android project. Run by .github/workflows/android-apk.yml.
const fs = require('node:fs');
const path = require('node:path');

const raw = String(process.env.SERVER_URL || '').trim();
let url;
try { url = new URL(raw); } catch { url = null; }
if (!url || url.protocol !== 'https:' || url.username || url.password) {
  console.error(`SERVER_URL must be a plain https:// address, got: ${JSON.stringify(raw)}`);
  process.exit(1);
}
const server = url.origin;
const build = Math.max(1, parseInt(process.env.APK_BUILD || '1', 10) || 1);

if (process.argv.includes('--patch-manifest')) {
  const file = path.join(__dirname, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
  let xml = fs.readFileSync(file, 'utf8');
  for (const perm of ['android.permission.CAMERA', 'android.permission.VIBRATE', 'android.permission.RECORD_AUDIO', 'android.permission.MODIFY_AUDIO_SETTINGS']) {
    if (!xml.includes(perm)) xml = xml.replace('<application', `<uses-permission android:name="${perm}" />\n    <application`);
  }
  if (!xml.includes('android.hardware.camera')) xml = xml.replace('<application', '<uses-feature android:name="android.hardware.camera" android:required="false" />\n    <application');
  if (!xml.includes('android.hardware.microphone')) xml = xml.replace('<application', '<uses-feature android:name="android.hardware.microphone" android:required="false" />\n    <application');
  fs.writeFileSync(file, xml);
  console.log('AndroidManifest patched:', file);

  // White status-bar icon for notifications (Android tints it); the launcher icon / splash come from @capacitor/assets.
  const res = path.join(__dirname, 'android', 'app', 'src', 'main', 'res');
  for (const d of fs.readdirSync(path.join(__dirname, 'assets', 'notification'))) {
    fs.mkdirSync(path.join(res, d), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'assets', 'notification', d, 'ic_stat_cp.png'), path.join(res, d, 'ic_stat_cp.png'));
  }
  console.log('notification icon copied');

  // Stable signing key + increasing versionCode, so a new APK installs over the old one (Android rejects a different key).
  const gradle = path.join(__dirname, 'android', 'app', 'build.gradle');
  let g = fs.readFileSync(gradle, 'utf8');
  if (!g.includes('chemsouStable')) {
    g += `
// --- added by configure.js ---
android {
    defaultConfig {
        versionCode ${build}
        versionName "1.${build}"
    }
    signingConfigs {
        chemsouStable {
            storeFile file(System.getenv("CP_KEYSTORE"))
            storePassword System.getenv("CP_KEYSTORE_PASS")
            keyAlias System.getenv("CP_KEY_ALIAS")
            keyPassword System.getenv("CP_KEYSTORE_PASS")
        }
    }
    buildTypes {
        debug { signingConfig signingConfigs.chemsouStable }
    }
}
`;
    fs.writeFileSync(gradle, g);
    console.log('build.gradle patched: versionCode', build);
  }
  process.exit(0);
}

const config = {
  appId: 'com.chemsouprime.app',
  appName: 'Chemsou Prime',
  webDir: 'www',
  plugins: { LocalNotifications: { smallIcon: 'ic_stat_cp', iconColor: '#0f766e' } },
  server: { url: server, cleartext: false, allowNavigation: [url.host], errorPath: 'error.html' },
  // The web app reads this to know which APK build is installed and to offer newer ones.
  // adjustMarginsForEdgeToEdge 'auto': on Android 15+ (edge-to-edge enforced) keep the page out from under the
  // status bar (date/time) and the navigation/gesture bar.
  android: { allowMixedContent: false, appendUserAgent: `ChemsouPrimeApk/${build}`, adjustMarginsForEdgeToEdge: 'auto' },
};
fs.writeFileSync(path.join(__dirname, 'capacitor.config.json'), JSON.stringify(config, null, 2));

const esc = JSON.stringify(server); // safe JS string literal
const page = (body) => `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Chemsou Prime</title><style>body{font-family:system-ui,sans-serif;background:#0f766e;color:#fff;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;text-align:center}
.b{padding:24px}button{font:inherit;font-size:1.2rem;padding:14px 28px;border-radius:12px;border:0;background:#fff;color:#0f766e;font-weight:700;margin-top:16px}</style></head>
<body><div class="b">${body}</div><script>var SERVER=${esc};</script></body></html>`;
fs.mkdirSync(path.join(__dirname, 'www'), { recursive: true });
fs.writeFileSync(path.join(__dirname, 'www', 'index.html'), page('<h1>Chemsou Prime</h1><p>جارٍ الاتصال بالخادم…</p><script>location.replace(SERVER)</script>'));
fs.writeFileSync(path.join(__dirname, 'www', 'error.html'), page('<h1>تعذر الاتصال بالخادم</h1><p>تحقق من الإنترنت. إذا كان الخادم في وضع السكون فقد يستغرق تشغيله دقيقة.</p><button onclick="location.replace(SERVER)">إعادة المحاولة</button>'));
console.log('Capacitor configured for', server);
