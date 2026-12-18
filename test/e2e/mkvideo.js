const bwip = require('bwip-js'); const fs = require('fs');
const W = 640, H = 480;
function frameFor(text) {
  const Y = Buffer.alloc(W * H, 235);
  if (text) {
    const sbs = bwip.raw('code128', text, {})[0].sbs; const mod = 3; const total = sbs.reduce((a, b) => a + b, 0) * mod;
    let x = Math.floor((W - total) / 2);
    for (let i = 0; i < sbs.length; i++) { const w = sbs[i] * mod;
      if (i % 2 === 0) for (let yy = 150; yy < 330; yy++) for (let xx = x; xx < x + w; xx++) Y[yy * W + xx] = 16;
      x += w; }
  }
  return Buffer.concat([Y, Buffer.alloc(W * H / 2, 128)]);
}
const codes = JSON.parse(process.argv[2]);
const out = [Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`)];
for (const c of codes) { const f = frameFor(c); for (let i = 0; i < (c ? 25 : 8); i++) out.push(Buffer.from('FRAME\n'), f); }
fs.writeFileSync(process.argv[3], Buffer.concat(out)); console.log('wrote', process.argv[3], fs.statSync(process.argv[3]).size);
