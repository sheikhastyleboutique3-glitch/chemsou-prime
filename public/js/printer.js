// Bluetooth (BLE) thermal label printing with ESC/POS raster commands.
// Transport: the native plugin inside the Android APK (Capacitor BluetoothLe), or Web Bluetooth in Chrome for Android.
// Many cheap 58/80 mm printers expose one of the BLE services below. Printers that only speak "classic" Bluetooth (SPP)
// are not reachable from a web page: for those use system printing (e.g. through the RawBT app).

export const PRINTER_SERVICES = [
  '000018f0-0000-1000-8000-00805f9b34fb', // most common Chinese thermal printers
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455', // Microchip ISSC transparent UART
  '0000ff00-0000-1000-8000-00805f9b34fb',
  '0000fee7-0000-1000-8000-00805f9b34fb',
  '0000ae30-0000-1000-8000-00805f9b34fb',
  '0000ffe0-0000-1000-8000-00805f9b34fb', // HM-10 style modules
];

const native = () => (window.Capacitor?.isNativePlatform?.() && window.Capacitor.Plugins?.BluetoothLe) || null;
export const bluetoothPrintSupported = () => !!native() || !!navigator.bluetooth;

const toHex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let conn = null; // { name, write(u8), close() }

async function connectNative() {
  const ble = native();
  await ble.initialize({ androidNeverForLocation: true });
  const dev = await ble.requestDevice({ optionalServices: PRINTER_SERVICES });
  await ble.connect({ deviceId: dev.deviceId, timeout: 15000 });
  const { services } = await ble.getServices({ deviceId: dev.deviceId });
  for (const s of services) for (const c of s.characteristics) {
    const p = c.properties || {};
    if (p.write || p.writeWithoutResponse) {
      const method = p.writeWithoutResponse ? 'writeWithoutResponse' : 'write';
      return { name: dev.name || 'Printer', write: (u8) => ble[method]({ deviceId: dev.deviceId, service: s.uuid, characteristic: c.uuid, value: toHex(u8) }), close: () => ble.disconnect({ deviceId: dev.deviceId }).catch(() => {}) };
    }
  }
  await ble.disconnect({ deviceId: dev.deviceId }).catch(() => {});
  throw new Error('لم يتم العثور على قناة كتابة في هذه الطابعة');
}

async function connectWeb() {
  const dev = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: PRINTER_SERVICES });
  const gatt = await dev.gatt.connect();
  for (const uuid of PRINTER_SERVICES) {
    let svc; try { svc = await gatt.getPrimaryService(uuid); } catch { continue; }
    for (const c of await svc.getCharacteristics()) {
      if (c.properties.writeWithoutResponse || c.properties.write) {
        const w = c.properties.writeWithoutResponse && c.writeValueWithoutResponse ? (u8) => c.writeValueWithoutResponse(u8) : (u8) => c.writeValue(u8);
        return { name: dev.name || 'Printer', write: w, close: () => gatt.disconnect() };
      }
    }
  }
  gatt.disconnect();
  throw new Error('هذه الطابعة لا تدعم الطباعة عبر Bluetooth LE');
}

export async function connectPrinter() {
  if (conn) return conn;
  if (native()) conn = await connectNative();
  else if (navigator.bluetooth) conn = await connectWeb();
  else throw new Error('هذا المتصفح لا يدعم البلوتوث. استخدم تطبيق Chemsou Prime (APK) أو Chrome على أندرويد.');
  return conn;
}
export function disconnectPrinter() { try { conn?.close(); } catch { /* ignore */ } conn = null; }
export const printerName = () => conn?.name || null;

// --- ESC/POS ---
// Convert a canvas to a 1-bit raster image command (GS v 0). Width is padded to a multiple of 8 dots.
export function canvasToEscPos(canvas, threshold = 160) {
  const w = canvas.width, h = canvas.height;
  const px = canvas.getContext('2d').getImageData(0, 0, w, h).data;
  return rasterFromRgba(px, w, h, threshold);
}
export function rasterFromRgba(px, w, h, threshold = 160) {
  const bytesPerRow = Math.ceil(w / 8);
  const out = new Uint8Array(8 + bytesPerRow * h);
  out.set([0x1d, 0x76, 0x30, 0x00, bytesPerRow & 0xff, (bytesPerRow >> 8) & 0xff, h & 0xff, (h >> 8) & 0xff]);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    const lum = px[i + 3] < 128 ? 255 : 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
    if (lum < threshold) out[8 + y * bytesPerRow + (x >> 3)] |= 0x80 >> (x & 7);
  }
  return out;
}
export const ESC_INIT = new Uint8Array([0x1b, 0x40]);
export const feed = (lines = 3) => new Uint8Array([0x1b, 0x64, lines]);

export async function sendToPrinter(chunks, { chunkSize = 180, delayMs = 20 } = {}) {
  const c = await connectPrinter();
  try {
    for (const data of chunks) {
      for (let i = 0; i < data.length; i += chunkSize) { await c.write(data.subarray(i, i + chunkSize)); await sleep(delayMs); }
    }
  } catch (e) { disconnectPrinter(); throw e; }
}
