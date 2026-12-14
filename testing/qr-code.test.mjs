// Optional QR code detection (qrCodeDetection option): scheduling, scanner loop, jsQR decoding
// on rendered camera-like frames, and the Controller end to end in headless Chromium (jsQR
// worker path: headless Chromium on Linux has no native BarcodeDetector).
// Run: node testing/qr-code.test.mjs   (the browser part needs `npm run build`, playwright-core
// and Chromium, see CHROMIUM_PATH; pass --no-browser to skip it)

import {createServer} from 'http';
import {existsSync} from 'fs';
import {readFile} from 'fs/promises';
import {extname, join, dirname} from 'path';
import {fileURLToPath} from 'url';
import QRCode from 'qrcode';
import {QrCodeSchedule, QrCodeScanner, DEFAULT_QR_CODE_INTERVAL, DEFAULT_QR_CODE_COOLDOWN} from '../src/image-target/qr-code-scanner.js';
import {decodeQrCode} from '../src/image-target/qr-code-decode.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const NO_BROWSER = process.argv.includes('--no-browser');

let failures = 0;
const check = (name, cond, detail) => {
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (detail ? `  (${detail})` : ''));
  if (!cond) failures++;
};

const qrModules = (text) => {
  const {modules} = QRCode.create(text, {errorCorrectionLevel: 'M'});
  return {size: modules.size, data: Array.from(modules.data)};
};

// render a QR code into a grey camera-like frame: rotation, scale, perspective-ish shear,
// uneven light, sensor noise
const renderQrFrame = (text, {width = 640, height = 480, module = 4, angle = 0.2, shear = 0.08, light = 1, noise = 6, seed = 1} = {}) => {
  const qr = qrModules(text);
  const quiet = 4, n = qr.size + 2 * quiet;
  let s = seed;
  const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const rgba = new Uint8ClampedArray(width * height * 4);
  const cx = width / 2, cy = height / 2;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // inverse mapping: frame → QR module coords
      const dx = x - cx, dy = y - cy;
      let u = (cos * dx + sin * dy), v = (-sin * dx + cos * dy);
      u = u - shear * v;
      const mx = Math.floor(u / module + n / 2), my = Math.floor(v / module + n / 2);
      let value = 120 + 40 * (x / width); // table background
      if (mx >= 0 && my >= 0 && mx < n && my < n) {
        const qx = mx - quiet, qy = my - quiet;
        const dark = qx >= 0 && qy >= 0 && qx < qr.size && qy < qr.size && qr.data[qy * qr.size + qx];
        value = dark ? 35 : 225;
      }
      value = value * light * (0.85 + 0.15 * (1 - y / height)) + (rand() - 0.5) * 2 * noise;
      const o = (y * width + x) * 4;
      rgba[o] = value; rgba[o + 1] = value; rgba[o + 2] = value * 0.95; rgba[o + 3] = 255;
    }
  }
  return {rgba, width, height};
};

// 1. schedule: interval between empty scans, cooldown after a detection, reported once
{
  const sch = new QrCodeSchedule();
  check('defaults: 2s interval, 10s cooldown', sch.interval === DEFAULT_QR_CODE_INTERVAL && sch.cooldown === DEFAULT_QR_CODE_COOLDOWN
    && DEFAULT_QR_CODE_INTERVAL === 2000 && DEFAULT_QR_CODE_COOLDOWN === 10000);
  check('first scan due immediately', sch.isDue(0));
  check('nothing found: nothing reported', sch.record(0, null) === null);
  check('nothing found: next scan after the interval', !sch.isDue(1999) && sch.isDue(2000));
  check('code found: its text is reported', sch.record(2000, 'https://example.com/x') === 'https://example.com/x');
  check('code found: no scan during the cooldown', !sch.isDue(2000 + 9999) && sch.isDue(12000));
  const custom = new QrCodeSchedule({interval: 500, cooldown: 3000});
  custom.record(0, null);
  const afterEmpty = custom.isDue(500) && !custom.isDue(499);
  custom.record(500, 'a');
  check('custom interval/cooldown honoured', afterEmpty && !custom.isDue(3499) && custom.isDue(3500));
  check('invalid values fall back to defaults', new QrCodeSchedule({interval: 0, cooldown: -1}).interval === 2000
    && new QrCodeSchedule({interval: 0, cooldown: -1}).cooldown === 10000);
}

// 2. scanner loop (real timers, injected decoder): one report per cooldown while a code stays
//    in view; regular scans while there is none
{
  const run = (decode, opts, ms) => new Promise((resolve) => {
    const reports = [];
    let calls = 0;
    const scanner = new QrCodeScanner({...opts, decode: async () => { calls++; return decode(); }, onDetect: (t) => reports.push(t)});
    scanner.start({});
    setTimeout(() => { scanner.stop(); resolve({reports, calls}); }, ms);
  });
  const held = await run(() => 'CODE', {interval: 100, cooldown: 500}, 1300);
  check('code held in view: reported once per cooldown', held.reports.length >= 2 && held.reports.length <= 3, `${held.reports.length} reports in 1.3s, cooldown 0.5s`);
  check('code held in view: no scan during the cooldown', held.calls === held.reports.length, `${held.calls} scans`);
  const none = await run(() => null, {interval: 100, cooldown: 500}, 1050);
  check('no code: scanned every interval', none.calls >= 7 && none.calls <= 12, `${none.calls} scans in 1.05s at 100ms`);
  check('no code: nothing reported', none.reports.length === 0);
  const stopped = await run(() => 'CODE', {interval: 100, cooldown: 100}, 0);
  check('stop() halts the loop', stopped.calls <= 1);
}

// 3. jsQR decoding on camera-like frames
{
  const url = 'https://popcard.example/c/abc123-XyZ';
  const cases = [
    ['upright, sharp', {angle: 0, shear: 0}],
    ['rotated 0.2 rad + shear', {}],
    ['rotated 45°', {angle: Math.PI / 4, shear: 0.05}],
    ['small modules (3px)', {module: 3}],
    ['dim light', {light: 0.55}],
    ['noisy sensor', {noise: 18}],
  ];
  for (const [name, opts] of cases) {
    const f = renderQrFrame(url, opts);
    const text = decodeQrCode(f.rgba, f.width, f.height);
    check(`decode: ${name}`, text === url, text === null ? 'not decoded' : text);
  }
  const blank = renderQrFrame(url, {module: 0.0001});
  check('decode: no QR in frame → null', decodeQrCode(blank.rgba, blank.width, blank.height) === null);
}

// 4. Controller end to end in Chromium
if (!NO_BROWSER) {
  const {chromium} = await import('playwright-core');
  const LINUX_CHROMIUM = '/opt/pw-browsers/chromium';
  const CHROMIUM = process.env.CHROMIUM_PATH || (existsSync(LINUX_CHROMIUM) ? LINUX_CHROMIUM : chromium.executablePath());
  const MIME = {'.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript'};
  const server = createServer(async (req, res) => {
    try {
      const data = await readFile(join(ROOT, decodeURIComponent(req.url.split('?')[0])));
      res.writeHead(200, {'Content-Type': MIME[extname(req.url)] || 'application/octet-stream'});
      res.end(data);
    } catch (e) { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => server.listen(8127, r));
  const browser = await chromium.launch({executablePath: CHROMIUM, headless: true});
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('PAGE EXCEPTION:', e.message));
  await page.goto('http://localhost:8127/testing/qr-code.html');
  await page.waitForFunction('window.__ready === true', null, {timeout: 20000});
  const url = 'https://popcard.example/c/next-zone';
  const session = async (qr, options, ms) => {
    await page.evaluate((q) => window.__setQr(q), qr);
    await page.evaluate((o) => window.__start(o), options);
    await page.waitForTimeout(ms);
    const stats = await page.evaluate(() => window.__stats());
    await page.evaluate(() => window.__stop());
    return stats;
  };
  {
    const s = await session(qrModules(url), {qrCodeDetection: true, qrCodeInterval: 300, qrCodeCooldown: 1500}, 4000);
    const d = s.detections;
    check('browser: QR decoded through the Controller', d.length > 0 && d.every((x) => x.data === url), JSON.stringify(d.map((x) => x.data)));
    check('browser: first detection within ~1 interval', d.length > 0 && d[0].t < 1500, d.length ? `${d[0].t.toFixed(0)}ms` : '-');
    check('browser: reported once per cooldown (1.5s over 4s)', d.length >= 2 && d.length <= 3, `${d.length} detections`);
    const gaps = d.slice(1).map((x, i) => x.t - d[i].t);
    check('browser: no report inside the cooldown', gaps.every((g) => g >= 1450), gaps.map((g) => g.toFixed(0)).join(', '));
  }
  {
    const s = await session(qrModules(url), {qrCodeDetection: false}, 1500);
    check('browser: option off → no QR events', s.detections.length === 0);
  }
  {
    const s = await session(null, {qrCodeDetection: true, qrCodeInterval: 300}, 1500);
    check('browser: no QR in view → no QR events', s.detections.length === 0);
  }
  await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures ? 1 : 0);
