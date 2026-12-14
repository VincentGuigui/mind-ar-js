// Contact sheet of the use-case scenarios: one tile per scenario (green = ground truth,
// magenta = detection), a status bar on top of each tile (green pass / red fail).
// Run: node testing/white-border-scenarios-sheet.mjs [out.png] [id-substring...]
import {writeFileSync, mkdirSync} from 'fs';
import {join, dirname} from 'path';
import {fileURLToPath} from 'url';
import {SCENARIOS} from './white-border-scenarios.mjs';
import {runScenario} from './white-border-scenarios.test.mjs';
import {encodePNG, drawPolygon} from './png.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = process.argv[2] || join(ROOT, 'testing/.tmp/scenarios-sheet.png');
const filter = process.argv.slice(3);
const list = SCENARIOS.filter((s) => !filter.length || filter.some((f) => s.id.includes(f)));
const TW = 480, TH = 270, BAR = 6, COLS = Math.min(4, list.length);
const rows = Math.ceil(list.length / COLS);
const SW = COLS * (TW + 4), SH = rows * (TH + BAR + 4);
const sheet = new Uint8ClampedArray(SW * SH * 4).fill(40);
list.forEach((sc, k) => {
  const r = runScenario(sc);
  const img = new Uint8ClampedArray(r.frame.rgba);
  drawPolygon(img, TW, TH, r.frame.groundTruth.corners, [0, 255, 0]);
  if (r.result) drawPolygon(img, TW, TH, r.result.corners, [255, 0, 255]);
  const ox = (k % COLS) * (TW + 4), oy = Math.floor(k / COLS) * (TH + BAR + 4);
  for (let y = 0; y < BAR; y++) for (let x = 0; x < TW; x++) {
    const o = ((oy + y) * SW + ox + x) * 4;
    sheet[o] = r.pass ? 40 : 230; sheet[o + 1] = r.pass ? 200 : 40; sheet[o + 2] = 40; sheet[o + 3] = 255;
  }
  for (let y = 0; y < TH; y++) for (let x = 0; x < TW; x++) {
    const s = (y * TW + x) * 4, o = ((oy + BAR + y) * SW + ox + x) * 4;
    sheet[o] = img[s]; sheet[o + 1] = img[s + 1]; sheet[o + 2] = img[s + 2]; sheet[o + 3] = 255;
  }
  console.log(`${String(k + 1).padStart(2)}. ${sc.id} ${r.verdict}`);
});
mkdirSync(dirname(out), {recursive: true});
writeFileSync(out, encodePNG(sheet, SW, SH));
console.log('sheet: ' + out);
