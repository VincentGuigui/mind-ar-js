// Randomized robustness sweep for white-border tracking (reproducible: seeded).
// Run: node testing/white-border-sweep.mjs [count=300] [--compare <old-pixels-module.mjs>]
//
// Draws random combinations of pose, background, lighting, optics, occlusion and card
// physics (the same knobs as the use-case scenarios, but mixed freely), runs the tracker's
// pixel stage + matcher and reports: detection rate, corner accuracy (median / p90 of the
// worst corner), wrong locks (detected > 5px off) and false positives on card-less frames.
// --compare runs a second pixel-stage implementation on the same frames (e.g. a previous
// git version exporting whiteMask/strictWhiteMask/quadComponents) for an A/B table.
import {renderFrame, defaultParams} from './synthetic-frame.mjs';
import {makeTracker, referenceSignature} from './white-border-scenarios.test.mjs';

const args = process.argv.slice(2);
const COUNT = parseInt(args.find((a) => /^\d+$/.test(a)) || '300', 10);
const cmpPath = args.includes('--compare') ? args[args.indexOf('--compare') + 1] : null;
const W = defaultParams.width, H = defaultParams.height;

const mulberry32 = (seed) => () => {
  seed |= 0; seed = seed + 0x6D2B79F5 | 0;
  let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
  return ((t ^ t >>> 14) >>> 0) / 4294967296;
};

export const randomParams = (seed, withCard = true) => {
  const r = mulberry32(seed);
  const pick = (arr) => arr[Math.floor(r() * arr.length)];
  const p = {
    aa: 3, seed,
    ratio: pick([0.62, 0.7, 0.7, 0.75, 1.42]),
    distance: 150 + r() * 220,
    rotZ: (r() - 0.5) * 70, tiltX: (r() - 0.5) * 90, tiltY: (r() - 0.5) * 80,
    offsetX: (r() - 0.5) * 60, offsetY: (r() - 0.5) * 30,
    borderFrac: 0.03 + r() * 0.07,
    content: pick(['photo', 'photo', 'whiteZones', 'dark', 'bright', 'sky']),
    background: pick(['clutter', 'plain', 'white', 'wood', 'sky', 'tiles', 'board']),
    autoExposure: true, lightLevel: 0.75 + r() * 0.45, warmth: r() < 0.3 ? r() : 0, gradient: r() < 0.3 ? r() * 0.8 : 0,
    vignette: r() < 0.3 ? r() * 0.6 : 0, noise: r() * 10,
    colorCast: r() < 0.2 ? [0.8 + r() * 0.4, 0.9 + r() * 0.2, 0.8 + r() * 0.4] : null,
    motionBlur: r() < 0.25 ? {length: 2 + r() * 8, angle: r() * 180} : null,
    defocus: r() < 0.2 ? 1 + Math.round(r()) : 0,
    shadow: r() < 0.2 ? {angle: r() * 360, offset: 0.3 + r() * 0.4, strength: 0.15 + r() * 0.25, softness: 1 + r() * 15} : null,
    glare: r() < 0.2 ? {nu: r(), nv: r(), radius: 0.06 + r() * 0.1, strength: 0.5 + r() * 0.5} : null,
    cornerRadius: r() < 0.2 ? r() * 0.04 : 0, bend: r() < 0.2 ? r() * 0.03 : 0,
    fingers: r() < 0.3 ? [{tip: [r() < 0.5 ? 0.05 : 0.95, 0.2 + r() * 0.6], angle: r() * 360, width: 0.08 + r() * 0.06, length: 0.5}] : [],
  };
  if (p.ratio > 1) p.distance += 120; // portrait cards need more room in a landscape frame
  if (!withCard) p.distance = 100000;
  return p;
};

const worstError = (corners, gt) => {
  let best = Infinity;
  for (let s = 0; s < 4; s++) {
    let w = 0;
    for (let i = 0; i < 4; i++) w = Math.max(w, Math.hypot(corners[(i + s) % 4].x - gt[i].x, corners[(i + s) % 4].y - gt[i].y));
    best = Math.min(best, w);
  }
  return best;
};

// is the whole card inside the frame (otherwise a miss is expected, not a failure)?
const fullyVisible = (gt) => gt.every((c) => c.x >= 2 && c.y >= 2 && c.x <= W - 3 && c.y <= H - 3);

const runAll = async (detect, label, withSignature = false) => {
  const stats = {label, n: 0, found: 0, errs: [], wrong: 0, negN: 0, fp: 0};
  const track = (params, frame) => {
    const tracker = makeTracker(params, withSignature ? referenceSignature(params) : null);
    tracker._lastView = {data: frame.rgba, sx: 0, sy: 0, scale: 1, dw: W, dh: H};
    return tracker.matchQuad(detect(frame.rgba), [0]);
  };
  for (let i = 0; i < COUNT; i++) {
    const params = randomParams(1000 + i);
    const frame = renderFrame(params);
    if (!fullyVisible(frame.groundTruth.corners)) continue;
    const res = track(params, frame);
    stats.n++;
    if (res) {
      stats.found++;
      const e = worstError(res.corners, frame.groundTruth.corners);
      stats.errs.push(e);
      if (e > 5) stats.wrong++;
    }
  }
  for (let i = 0; i < Math.round(COUNT / 3); i++) {
    const params = randomParams(5000 + i, false);
    const frame = renderFrame(params);
    stats.negN++;
    if (track(params, frame)) stats.fp++;
  }
  return stats;
};

const report = (s) => {
  const e = s.errs.slice().sort((a, b) => a - b);
  const q = (f) => e.length ? e[Math.min(e.length - 1, Math.floor(f * e.length))].toFixed(2) : '-';
  const good = s.errs.filter((x) => x <= 2).length;
  console.log(`${s.label.padEnd(10)} detected ${(100 * s.found / s.n).toFixed(1).padStart(5)}%  ` +
    `accurate(<=2px) ${(100 * good / s.n).toFixed(1).padStart(5)}%  median ${q(0.5)}px  p90 ${q(0.9)}px  ` +
    `wrong locks ${s.wrong}/${s.n}  false positives ${s.fp}/${s.negN}`);
};

const isMain = process.argv[1] && process.argv[1].endsWith('white-border-sweep.mjs');
if (isMain) {
  const {detectQuads} = await import('../src/image-target/white-border-pixels.js');
  const toCands = (list) => list.map((c) => Object.assign(c.corners.slice(), {support: c.support}));
  const t0 = Date.now();
  const results = [];
  for (const sig of [false, true]) {
    if (cmpPath) {
      const old = await import(cmpPath);
      results.push(await runAll((rgba) => {
        const m = old.whiteMask(rgba, W, H);
        return old.strictWhiteMask ? old.quadComponents(m, W, H, old.strictWhiteMask(rgba, W, H)) : old.quadComponents(m, W, H);
      }, sig ? 'prev+sig' : 'previous', sig));
    }
    results.push(await runAll((rgba) => toCands(detectQuads(rgba, W, H)), sig ? 'curr+sig' : 'current', sig));
  }
  console.log(`${COUNT} random frames (+${Math.round(COUNT / 3)} card-less) per run, ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  results.forEach(report);
}
