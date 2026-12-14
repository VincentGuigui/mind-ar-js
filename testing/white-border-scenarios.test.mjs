// White-border tracking USE-CASE SCENARIO suite (no DOM needed).
// Run: node testing/white-border-scenarios.test.mjs [--images] [--only <id-substring>]
//
// Renders every situation of testing/white-border-scenarios.mjs (hand-held, white wall,
// outdoor haze, A4 sheets, blur, shadows, glare, bent/rounded cards, negatives...) with the
// synthetic camera renderer, runs the tracker's REAL pixel stage (white balance, multi-level
// discovery, sub-pixel edge refinement — exactly what findQuadCandidates runs after the canvas
// readback) and the matcher (ratio gate, optional content signature), and scores the result per
// scenario. A second section checks the tracking shortcut (previous quad refined as a hint).
// --images writes testing/.tmp/scenarios/<id>.png: green = ground truth, magenta = detected.

import {mkdirSync, writeFileSync} from 'fs';
import {join, dirname} from 'path';
import {fileURLToPath} from 'url';
import {Matrix, inverse} from 'ml-matrix';
import {WhiteBorderTracker} from '../src/image-target/white-border-tracker.js';
import {Estimator} from '../src/image-target/estimation/estimator.js';
import {computeSignature} from '../src/image-target/white-border-signature.js';
import {renderFrame, cameraIntrinsics, defaultParams, flatCardSampler} from './synthetic-frame.mjs';
import {SCENARIOS} from './white-border-scenarios.mjs';
import {encodePNG, drawPolygon, upscale} from './png.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'testing/.tmp/scenarios');
const args = process.argv.slice(2);
const IMAGES = args.includes('--images');
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;

const W = defaultParams.width, H = defaultParams.height;

export const makeTracker = (params, signature) => {
  const ratio = params.ratio || defaultParams.ratio;
  const K = cameraIntrinsics(W, H);
  const t = Object.create(WhiteBorderTracker.prototype);
  t.inputWidth = W; t.inputHeight = H;
  t.markerDimensions = [[defaultParams.cardWidthUnits, defaultParams.cardWidthUnits * ratio]];
  t.debugMode = false;
  t.estimator = new Estimator(K);
  t.kInv = inverse(new Matrix(K));
  t.workScale = 1; t.workWidth = W; t.workHeight = H;
  t.borderWidth = params.borderFrac || defaultParams.borderFrac;
  t.targetSignatures = signature ? [Float64Array.from(signature)] : null;
  t._lastView = null;
  return t;
};

// the reference signature the Creator would compute from the flat target image
export const referenceSignature = (params) =>
  computeSignature(flatCardSampler(params), params.borderFrac || defaultParams.borderFrac);

export const runScenario = (sc) => {
  const frame = renderFrame(sc.params);
  const tracker = makeTracker(sc.params, sc.signature ? referenceSignature(sc.params) : null);
  tracker._lastView = {data: frame.rgba, sx: 0, sy: 0, scale: 1, dw: W, dh: H};
  // exactly findQuadCandidates' output after its canvas readback (analysis scale 1)
  const quads = tracker._toInputCoords(tracker._detectPixels(frame.rgba, W, H), {sx: 0, sy: 0, scale: 1});
  const result = tracker.matchQuad(quads, [0]);
  let worst = null, mean = null;
  if (result) {
    let best = {worst: Infinity, mean: Infinity};
    for (let shift = 0; shift < 4; shift++) {
      let w = 0, s = 0;
      for (let i = 0; i < 4; i++) {
        const c = result.corners[(i + shift) % 4], g = frame.groundTruth.corners[i];
        const d = Math.hypot(c.x - g.x, c.y - g.y);
        w = Math.max(w, d); s += d;
      }
      if (w < best.worst) best = {worst: w, mean: s / 4};
    }
    worst = best.worst; mean = best.mean;
  }
  const detected = result !== null;
  let pass, verdict;
  if (sc.expect === 'track') {
    pass = detected && worst <= sc.tol;
    verdict = !detected ? 'MISSED' : (pass ? 'ok' : 'INACCURATE');
  } else if (sc.expect === 'safe') {
    pass = !detected || worst <= sc.tol;
    verdict = !detected ? 'ok (not detected)' : (pass ? 'ok' : 'WRONG LOCK');
  } else if (sc.expect === 'limit') {
    pass = true; // documented limitation: reported, not scored
    verdict = !detected ? 'limit: missed' : (worst <= sc.tol ? 'limit: ok' : 'limit: wrong lock');
  } else {
    pass = !detected;
    verdict = pass ? 'ok (rejected)' : 'FALSE POSITIVE';
  }
  return {sc, frame, quads, result, worst, mean, detected, pass, verdict};
};

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  if (IMAGES) mkdirSync(OUT, {recursive: true});
  let failures = 0;
  const groups = {};
  const t0 = Date.now();
  for (const sc of SCENARIOS) {
    if (only && !sc.id.includes(only)) continue;
    const r = runScenario(sc);
    if (!r.pass) failures++;
    (groups[sc.group] = groups[sc.group] || {n: 0, ok: 0}).n++;
    if (r.pass) groups[sc.group].ok++;
    const err = r.worst === null ? '      -     ' : `${r.worst.toFixed(2).padStart(6)}px max`;
    console.log(`${r.pass ? 'PASS' : 'FAIL'} ${sc.id.padEnd(30)} ${sc.expect.padEnd(6)} ${err}  ${r.verdict.padEnd(18)} ${sc.desc}`);
    if (IMAGES) {
      const img = new Uint8ClampedArray(r.frame.rgba);
      drawPolygon(img, W, H, r.frame.groundTruth.corners, [0, 255, 0]);
      if (r.result) drawPolygon(img, W, H, r.result.corners, [255, 0, 255]);
      writeFileSync(join(OUT, sc.id + '.png'), encodePNG(upscale(img, W, H, 2), W * 2, H * 2));
    }
  }
  // tracking shortcut: the previous frame's quad (ground truth moved by a few px, as between
  // two frames) is refined directly — it must land as accurately as discovery; a hint far off
  // the card, or over a scene without a card, must not be "confirmed" (falls back to discovery)
  if (!only) {
    console.log('\ntracking hints:');
    const hintCheck = (name, ok, detail) => {
      if (!ok) failures++;
      console.log(`${ok ? 'PASS' : 'FAIL'} ${name.padEnd(42)} ${detail}`);
    };
    const moved = (corners, dx, dy) => corners.map((c) => ({x: c.x + dx, y: c.y + dy}));
    const worstErr = (corners, gt) => Math.min(...[0, 1, 2, 3].map((shift) =>
      Math.max(...gt.map((g, i) => Math.hypot(corners[(i + shift) % 4].x - g.x, corners[(i + shift) % 4].y - g.y)))));
    let n = 0, worstSeen = 0;
    for (const sc of SCENARIOS.filter((x) => x.expect === 'track')) {
      const frame = renderFrame(sc.params);
      const tracker = makeTracker(sc.params, null);
      const hint = moved(frame.groundTruth.corners, 4, -3);
      const out = tracker._detectPixels(frame.rgba, W, H, tracker._toAnalysisCoords([hint], {sx: 0, sy: 0, scale: 1}));
      const best = Math.min(...out.map((c) => worstErr(c.corners, frame.groundTruth.corners)));
      n++;
      worstSeen = Math.max(worstSeen, best);
      if (!(best <= sc.tol)) hintCheck(`hint ${sc.id}`, false, `best candidate ${best.toFixed(2)}px > tol ${sc.tol}px`);
    }
    hintCheck(`hint refined on all ${n} 'track' scenarios`, true, `worst ${worstSeen.toFixed(2)}px`);
    const ref = SCENARIOS.find((x) => x.id.startsWith('ref'));
    const refFrame = renderFrame(ref.params);
    const refTracker = makeTracker(ref.params, null);
    const far = moved(refFrame.groundTruth.corners, 60, 45);
    const farOut = refTracker._detectPixels(refFrame.rgba, W, H, refTracker._toAnalysisCoords([far], {sx: 0, sy: 0, scale: 1}));
    const farBest = Math.min(...farOut.map((c) => worstErr(c.corners, refFrame.groundTruth.corners)));
    hintCheck('hint 60px off: discovery still finds the card', farBest <= 1, `${farBest.toFixed(2)}px`);
    for (const neg of SCENARIOS.filter((x) => x.expect === 'reject' && !x.signature)) {
      const frame = renderFrame(neg.params);
      const tracker = makeTracker(neg.params, null);
      const out = tracker._detectPixels(frame.rgba, W, H, tracker._toAnalysisCoords([refFrame.groundTruth.corners], {sx: 0, sy: 0, scale: 1}));
      const res = tracker.matchQuad(tracker._toInputCoords(out, {sx: 0, sy: 0, scale: 1}), [0]);
      hintCheck(`hint over ${neg.id}: nothing confirmed`, res === null, res === null ? 'ok' : 'FALSE POSITIVE');
    }
  }
  console.log('\nby group: ' + Object.entries(groups).map(([g, v]) => `${g} ${v.ok}/${v.n}`).join(', '));
  console.log(`(${((Date.now() - t0) / 1000).toFixed(1)}s)` + (IMAGES ? `  images: testing/.tmp/scenarios/` : ''));
  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
  process.exit(failures ? 1 : 0);
}
