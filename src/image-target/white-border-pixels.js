// Pure pixel stage of the white-border tracker. No DOM and no class state, so it runs
// identically on the main thread (WhiteBorderTracker) and inside the offload worker
// (white-border-tracker.worker.js).
//
// detectQuads() — the production pipeline:
//   1. white balance: estimate the illuminant from the brightest pixels and neutralize it, so a
//      border under tungsten / LED light still reads as near-grey (chroma gate) and bright;
//   2. multi-level discovery: label connected "white" components at several levels relative to
//      the frame's bright percentile (near-pure white → loose → shadow-tolerant). A white wall,
//      hazy sky or a sheet of paper merges with the border at the loose level but not at the
//      near-pure one; a shadowed half-border drops out at the loose level but not at the low
//      one — whichever level isolates the card yields a clean quad, candidates are pooled;
//   3. sub-pixel edge refinement: along the middle of each coarse edge, profile the brightness
//      across the edge and locate the 50% crossing between the border's white plateau and the
//      outside level (symmetric under blur/defocus/anti-aliasing), robust-fit a line per edge,
//      corners = intersections of adjacent lines (recovers occluded and rounded corners);
//   4. scoring and rejection: edge support (share of edge samples with real contrast) gates and
//      ranks candidates; a quad whose interior is uniformly white (a blank sheet, a tile, a
//      patch of wall) is rejected — a white-bordered print always has some content inside.
//
// whiteMask() / quadComponents() — the single-level primitives, kept for tests and tools.

// bright reference: this percentile of (white-balanced) brightness = the border's white level
const WHITE_PERCENTILE = 0.98;
// legacy single-level mask (whiteMask): threshold = max(MIN_WHITE_LUMA, WHITE_RELATIVE * p98)
const MIN_WHITE_LUMA = 100;
const WHITE_RELATIVE = 0.85;
const MAX_CHROMA_RATIO = 0.3;
// discovery levels for detectQuads: relative brightness threshold + max chroma/brightness
const DISCOVERY_LEVELS = [
  {rel: 0.95, chroma: 0.12}, // near-pure white: separates the border from white-ish surfaces
  {rel: 0.85, chroma: 0.30}, // loose: camera exposure, mild shading
  {rel: 0.70, chroma: 0.25}, // vignetting, soft shadow, dim corners
  {rel: 0.55, chroma: 0.20}, // half the border in a cast shadow
];
// absolute floor for any white threshold (0..255): low light still has a bright border
const MIN_WHITE_FLOOR = 40;
// white balance gains are clamped to this range (avoid amplifying a colored highlight)
const MAX_WB_GAIN = 1.8;
const MIN_WB_GAIN = 0.6;
// candidate size gates: component pixels (a thin far border is a sparse ring) and hull area
const MIN_COMPONENT_PIXELS_RATIO = 0.0015;
const MIN_COMPONENT_AREA_RATIO = 0.008;
// quad area / convex hull area: how "quadrilateral" the white region must be
const MIN_QUAD_FILL = 0.85;
// at most this many components per level go to refinement, most ring-like × biggest first: a
// card is a white ring around its content, a blank sheet / tile / patch of wall is solid white
const MAX_CANDIDATES_PER_LEVEL = 6;
// edge refinement: sampled fraction of each edge (skips rounded/occluded corners), contrast
// needed across the edge, and the edge support a candidate needs (per edge / on average)
const EDGE_SAMPLE_FROM = 0.12;
const EDGE_SAMPLE_TO = 0.88;
const MIN_EDGE_CONTRAST = 12;
const MIN_EDGE_SUPPORT = 0.3;
const MIN_MEAN_SUPPORT = 0.55;
// tracking shortcut (detectQuads hints): edge support a refined previous quad needs
const MIN_HINT_SUPPORT = 0.85;
// ...and the largest corner motion (px, or fraction of the quad diagonal) it may show
const MIN_HINT_MOTION = 4;
const HINT_MOTION_RATIO = 0.025;
// interior content test: share of interior samples that must differ from the border white
const MIN_CONTENT_FRACTION = 0.1;
// two candidates whose corners are all within this distance (px, or fraction of size) are one
const DEDUPE_PX = 3;

// ---------------------------------------------------------------------------------------------
// brightness / chroma analysis

// white-balanced brightness (max channel) and chroma (max-min) per pixel, plus the bright
// percentile. The illuminant is the mean color of the pixels above the 97th brightness
// percentile — in a white-border scene those are mostly the border itself.
const analyzeWhite = (rgba, width, height) => {
  const n = width * height;
  // one pass: brightness histogram + per-bin channel sums (for the illuminant estimate)
  const histogram = new Uint32Array(256);
  const sumR = new Float64Array(256), sumG = new Float64Array(256), sumB = new Float64Array(256);
  for (let o = 0, end = n * 4; o < end; o += 4) {
    const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
    const v = r > g ? (r > b ? r : b) : (g > b ? g : b);
    histogram[v]++;
    sumR[v] += r; sumG[v] += g; sumB[v] += b;
  }
  const percentile = (h, q) => {
    let count = 0;
    const target = n * q;
    for (let v = 0; v < 256; v++) {
      count += h[v];
      if (count >= target) return v;
    }
    return 255;
  };
  const brightCut = percentile(histogram, 0.97);
  let sr = 0, sg = 0, sb = 0, sn = 0;
  for (let v = brightCut; v < 256; v++) {
    sr += sumR[v]; sg += sumG[v]; sb += sumB[v]; sn += histogram[v];
  }
  let gr = 1, gg = 1, gb = 1;
  if (sn > 0 && sr > 0 && sg > 0 && sb > 0) {
    const m = Math.max(sr, sg, sb);
    const clamp = (g) => Math.max(MIN_WB_GAIN, Math.min(MAX_WB_GAIN, g));
    gr = clamp(m / sr); gg = clamp(m / sg); gb = clamp(m / sb);
  }
  // per-channel gain lookup tables (exactly min(255, v * gain))
  const lutR = new Float64Array(256), lutG = new Float64Array(256), lutB = new Float64Array(256);
  for (let v = 0; v < 256; v++) {
    lutR[v] = Math.min(255, v * gr); lutG[v] = Math.min(255, v * gg); lutB[v] = Math.min(255, v * gb);
  }
  const bright = new Uint8Array(n);
  const chroma = new Uint8Array(n);
  const wbHistogram = new Uint32Array(256);
  for (let i = 0, o = 0; i < n; i++, o += 4) {
    const r = lutR[rgba[o]], g = lutG[rgba[o + 1]], b = lutB[rgba[o + 2]];
    let max = r, min = r;
    if (g > max) max = g; else if (g < min) min = g;
    if (b > max) max = b; else if (b < min) min = b;
    const v = max | 0;
    bright[i] = v;
    chroma[i] = max - min;
    wbHistogram[v]++;
  }
  return {bright, chroma, p98: percentile(wbHistogram, WHITE_PERCENTILE)};
};

// all discovery levels in one pass: bit k of the result is set when the pixel is "white" at
// DISCOVERY_LEVELS[k]
const levelBits = ({bright, chroma, p98}) => {
  const n = bright.length;
  const thresholds = DISCOVERY_LEVELS.map((l) => Math.max(MIN_WHITE_FLOOR, l.rel * p98));
  const minThreshold = Math.min(...thresholds);
  const bits = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const v = bright[i];
    if (v < minThreshold) continue;
    const c = chroma[i];
    let b = 0;
    for (let k = 0; k < thresholds.length; k++) {
      if (v >= thresholds[k] && c <= DISCOVERY_LEVELS[k].chroma * v) b |= 1 << k;
    }
    bits[i] = b;
  }
  return bits;
};

// legacy single-level mask (no white balance): brightness relative to the frame's brightest
// percentile + low chroma (near-grey)
const whiteMask = (rgba, width, height) => {
  const n = width * height;
  const brightness = new Uint8Array(n);
  const chroma = new Uint8Array(n);
  const histogram = new Uint32Array(256);
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    brightness[i] = max;
    chroma[i] = max - min;
    histogram[max]++;
  }
  let count = 0;
  let percentileBrightness = 255;
  const percentileTarget = n * WHITE_PERCENTILE;
  for (let v = 0; v < 256; v++) {
    count += histogram[v];
    if (count >= percentileTarget) {
      percentileBrightness = v;
      break;
    }
  }
  const threshold = Math.max(MIN_WHITE_LUMA, percentileBrightness * WHITE_RELATIVE);
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (brightness[i] >= threshold && chroma[i] <= MAX_CHROMA_RATIO * brightness[i]) {
      mask[i] = 1;
    }
  }
  return mask;
};

// ---------------------------------------------------------------------------------------------
// connected components → coarse quads

// scratch buffers reused across calls (one frame size at a time)
let scratch = null;
const getScratch = (n, height) => {
  if (scratch === null || scratch.n !== n || scratch.height !== height) {
    scratch = {n, height, visited: new Uint8Array(n), stack: new Int32Array(n),
      rowMin: new Int32Array(height).fill(0x7fffffff), rowMax: new Int32Array(height).fill(-1)};
  }
  return scratch;
};

// label the white components of `mask` (pixels where `mask[i] & bit`) and return the quad-like
// ones as {hull, quad, area, solidity} (quad = 4 hull vertices, analysis coords), biggest first
const componentQuads = (mask, width, height, minPixelsRatio = MIN_COMPONENT_PIXELS_RATIO, bit = 1) => {
  const n = width * height;
  const minPixels = n * minPixelsRatio;
  const minArea = n * MIN_COMPONENT_AREA_RATIO;
  const {visited, stack, rowMin, rowMax} = getScratch(n, height);
  visited.fill(0);
  // per-row horizontal extents of the current component (enough to build its convex hull);
  // rows are reset after each component, over its row span only
  const out = [];

  for (let start = 0; start < n; start++) {
    if ((mask[start] & bit) === 0 || visited[start] === 1) continue;
    let pixels = 0;
    let stackSize = 0;
    let minY = height, maxY = -1;
    stack[stackSize++] = start;
    visited[start] = 1;
    while (stackSize > 0) {
      const index = stack[--stackSize];
      const y = (index / width) | 0;
      const x = index - y * width;
      pixels++;
      if (x < rowMin[y]) rowMin[y] = x;
      if (x > rowMax[y]) rowMax[y] = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x > 0 && (mask[index - 1] & bit) !== 0 && visited[index - 1] === 0) { visited[index - 1] = 1; stack[stackSize++] = index - 1; }
      if (x < width - 1 && (mask[index + 1] & bit) !== 0 && visited[index + 1] === 0) { visited[index + 1] = 1; stack[stackSize++] = index + 1; }
      if (y > 0 && (mask[index - width] & bit) !== 0 && visited[index - width] === 0) { visited[index - width] = 1; stack[stackSize++] = index - width; }
      if (y < height - 1 && (mask[index + width] & bit) !== 0 && visited[index + width] === 0) { visited[index + width] = 1; stack[stackSize++] = index + width; }
    }
    let points = null;
    if (pixels >= minPixels) {
      points = [];
      for (let y = minY; y <= maxY; y++) {
        if (rowMax[y] < 0) continue;
        points.push([rowMin[y], y]);
        if (rowMax[y] !== rowMin[y]) points.push([rowMax[y], y]);
      }
    }
    for (let y = minY; y <= maxY; y++) { rowMin[y] = 0x7fffffff; rowMax[y] = -1; }
    if (points === null) continue;

    const hull = convexHull(points);
    if (hull.length < 4) continue;
    const hullArea = Math.abs(polygonArea(hull));
    if (hullArea < minArea) continue;
    const quad = simplifyToQuad(hull);
    const quadArea = Math.abs(polygonArea(quad));
    if (hullArea === 0 || quadArea / hullArea < MIN_QUAD_FILL) continue;
    // reject a fully white view (e.g. white wall): all 4 corners on the frame boundary
    const onBorder = quad.filter(([x, y]) => x <= 1 || y <= 1 || x >= width - 2 || y >= height - 2);
    if (onBorder.length === 4) continue;
    out.push({hull, quad, area: quadArea, solidity: Math.min(1, pixels / hullArea)});
  }
  out.sort((a, b) => b.area - a.area);
  return out;
};

// legacy single-mask pipeline: components + hull-edge line fit. Returns corner quads
// (analysis coords, clockwise from top-left), biggest first.
const quadComponents = (mask, width, height) => {
  return componentQuads(mask, width, height, 0).slice(0, 5)
    .map(({hull, quad}) => orderClockwise(refineCornersFromHull(hull, quad)));
};

// ---------------------------------------------------------------------------------------------
// production pipeline

// options.maxCandidates: cap on returned candidates (best first)
// options.hints: quads tracked in the previous frame (analysis coords, [x, y] or {x, y} corners)
// returns [{corners: [{x,y} x4 clockwise from top-left], support}] in analysis coords
const detectQuads = (rgba, width, height, {maxCandidates = 6, hints = null} = {}) => {
  const analysis = analyzeWhite(rgba, width, height);
  // tracking shortcut: refine the previous frame's quads directly (edge tracking). When every
  // hint is confirmed by strong edge support, discovery (the costly part) is skipped; any
  // doubt (fast motion, occlusion, lost card) falls through to the full pipeline.
  if (hints !== null && hints.length > 0) {
    const tracked = [];
    for (const hint of hints) {
      const quad = hint.map((p) => (Array.isArray(p) ? [p[0], p[1]] : [p.x, p.y]));
      const cx = (quad[0][0] + quad[1][0] + quad[2][0] + quad[3][0]) / 4;
      const cy = (quad[0][1] + quad[1][1] + quad[2][1] + quad[3][1]) / 4;
      quad.sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
      let r = refineEdges(quad, analysis, width, height);
      if (r === null) break;
      const r2 = refineEdges(r.corners, analysis, width, height);
      if (r2 !== null && r2.support >= 0.9 * r.support) r = r2;
      if (r.support < MIN_HINT_SUPPORT || !hasContent(r.corners, r.white, analysis, width, height)) break;
      // only small inter-frame motion is trusted: a larger jump may be a neighbouring edge (tile
      // grout, sheet edge) inside the search window, which discovery would not confuse
      const diag = Math.hypot(quad[2][0] - quad[0][0], quad[2][1] - quad[0][1]);
      const limit = Math.max(MIN_HINT_MOTION, HINT_MOTION_RATIO * diag);
      if (!sameQuad(r.corners, quad, limit)) break;
      tracked.push({corners: orderClockwise(r.corners), support: r.support});
    }
    if (tracked.length === hints.length) return tracked;
  }
  const bits = levelBits(analysis);
  const coarse = [];
  for (let k = 0; k < DISCOVERY_LEVELS.length; k++) {
    const components = componentQuads(bits, width, height, MIN_COMPONENT_PIXELS_RATIO, 1 << k)
      .sort((a, b) => b.area * (1.25 - b.solidity) - a.area * (1.25 - a.solidity))
      .slice(0, MAX_CANDIDATES_PER_LEVEL);
    for (const c of components) {
      // the identical component found again at another level: refine it once. A slightly
      // different outline (e.g. a dim corner dropped at a higher level) is refined separately
      if (coarse.some((k) => sameQuad(k.quad, c.quad, 1.5))) continue;
      coarse.push(c);
    }
  }
  const refined = [];
  for (const c of coarse) {
    // an outline within a few px of an already well-supported result converges to it: skip
    const diag = Math.hypot(c.quad[2][0] - c.quad[0][0], c.quad[2][1] - c.quad[0][1]);
    const near = Math.max(3, 0.03 * diag);
    if (refined.some((k) => k.support >= 0.9 && sameQuad(k.cornersArr, c.quad, near))) continue;
    let r = refineEdges(c.quad, analysis, width, height);
    if (r === null) continue;
    // second pass from the refined corners: the profiles are then centred on the true edges,
    // which matters when the coarse outline was off by several px (dim or occluded corner)
    const r2 = refineEdges(r.corners, analysis, width, height);
    if (r2 !== null && r2.support >= 0.9 * r.support) r = r2;
    if (!hasContent(r.corners, r.white, analysis, width, height)) continue;
    const entry = {corners: orderClockwise(r.corners), support: r.support, area: c.area, cornersArr: r.corners};
    // the same card refined from several coarse outlines: keep the best-supported one
    const dup = refined.findIndex((k) => sameQuad(k.cornersArr, r.corners, DEDUPE_PX));
    if (dup >= 0) {
      if (entry.support > refined[dup].support) refined[dup] = entry;
      continue;
    }
    refined.push(entry);
  }
  refined.sort((a, b) => (b.support * Math.sqrt(b.area)) - (a.support * Math.sqrt(a.area)));
  return refined.slice(0, maxCandidates).map(({corners, support}) => ({corners, support}));
};

// are two quads (arrays of [x, y]) the same up to corner order, within `tolerance` px?
const sameQuad = (a, b, tolerance) => {
  for (const p of a) {
    let near = false;
    for (const q of b) {
      if (Math.abs(p[0] - q[0]) <= tolerance && Math.abs(p[1] - q[1]) <= tolerance) { near = true; break; }
    }
    if (!near) return false;
  }
  return true;
};

// bilinear brightness sample (clamped to the frame)
const sampleBright = (bright, width, height, x, y) => {
  if (x < 0) x = 0; else if (x > width - 1) x = width - 1;
  if (y < 0) y = 0; else if (y > height - 1) y = height - 1;
  const x0 = x | 0, y0 = y | 0;
  const x1 = x0 < width - 1 ? x0 + 1 : x0, y1 = y0 < height - 1 ? y0 + 1 : y0;
  const fx = x - x0, fy = y - y0;
  const a = bright[y0 * width + x0], b = bright[y0 * width + x1];
  const c = bright[y1 * width + x0], d = bright[y1 * width + x1];
  return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
};

// sub-pixel refinement of a coarse quad (4 [x, y] vertices) against the white-balanced
// brightness: per edge, profile across the edge at regularly spaced points of its middle part,
// find the 50% crossing between the inner white plateau and the outside level, robust-fit a
// line. Returns {corners: [[x,y] x4], support, white} or null when the edges lack evidence.
const refineEdges = (quad, {bright, chroma, p98}, width, height) => {
  const cx = (quad[0][0] + quad[1][0] + quad[2][0] + quad[3][0]) / 4;
  const cy = (quad[0][1] + quad[1][1] + quad[2][1] + quad[3][1]) / 4;
  const minWhite = Math.max(MIN_WHITE_FLOOR, 0.4 * p98);
  const lines = [];
  const supports = [];
  const whites = [];
  for (let e = 0; e < 4; e++) {
    const a = quad[e], b = quad[(e + 1) % 4];
    const ex = b[0] - a[0], ey = b[1] - a[1];
    const len = Math.hypot(ex, ey);
    if (len < 4) return null;
    let nx = -ey / len, ny = ex / len;
    if (nx * (cx - (a[0] + b[0]) / 2) + ny * (cy - (a[1] + b[1]) / 2) < 0) { nx = -nx; ny = -ny; }
    const R = Math.max(4, Math.min(10, 0.08 * len)); // profile half-length (px)
    const step = 0.5;
    const nSteps = Math.round(2 * R / step) + 1;
    const profile = new Float64Array(nSteps);
    const samples = Math.max(6, Math.round(len * (EDGE_SAMPLE_TO - EDGE_SAMPLE_FROM)));
    const points = [];
    for (let s = 0; s < samples; s++) {
      const t = EDGE_SAMPLE_FROM + (EDGE_SAMPLE_TO - EDGE_SAMPLE_FROM) * (s + 0.5) / samples;
      const px = a[0] + ex * t, py = a[1] + ey * t;
      // profile[k] at offset d = -R + k*step along the inward normal
      let peak = -1, peakK = -1;
      for (let k = 0; k < nSteps; k++) {
        const d = -R + k * step;
        profile[k] = sampleBright(bright, width, height, px + nx * d, py + ny * d);
        if (d >= -1 && profile[k] > peak) { peak = profile[k]; peakK = k; }
      }
      if (peak < minWhite) continue;
      // the plateau must be near-grey (a white border, not a colored object)
      const pxi = Math.round(px + nx * (-R + peakK * step)), pyi = Math.round(py + ny * (-R + peakK * step));
      if (pxi >= 0 && pyi >= 0 && pxi < width && pyi < height) {
        const idx = pyi * width + pxi;
        if (chroma[idx] > 0.3 * bright[idx]) continue;
      }
      // outside level: the darkest samples just outside the plateau (mean of the 3 lowest) —
      // the thin contact shadow of a card lying on paper, or the background
      let o1 = Infinity, o2 = Infinity, o3 = Infinity;
      for (let k = 0; k < peakK; k++) {
        const v = profile[k];
        if (v < o1) { o3 = o2; o2 = o1; o1 = v; } else if (v < o2) { o3 = o2; o2 = v; } else if (v < o3) { o3 = v; }
      }
      if (o3 === Infinity) continue;
      const outside = (o1 + o2 + o3) / 3;
      const contrast = peak - outside;
      if (contrast < Math.max(MIN_EDGE_CONTRAST, 0.06 * peak)) continue;
      const mid = (peak + outside) / 2;
      // walk outward from the plateau to the first sample below the midpoint
      let crossing = null;
      for (let k = peakK; k > 0; k--) {
        if (profile[k - 1] < mid) {
          const f = (profile[k] - mid) / (profile[k] - profile[k - 1]);
          crossing = -R + (k - f) * step;
          break;
        }
      }
      if (crossing === null) continue;
      points.push([px + nx * crossing, py + ny * crossing]);
      whites.push(peak);
    }
    const support = points.length / samples;
    supports.push(support);
    if (support < MIN_EDGE_SUPPORT || points.length < 4) return null;
    lines.push(fitEdgeCurve(points, len));
  }
  const mean = (supports[0] + supports[1] + supports[2] + supports[3]) / 4;
  if (mean < MIN_MEAN_SUPPORT) return null;
  const corners = [];
  for (let i = 0; i < 4; i++) {
    const p = intersectEdgeCurves(lines[(i + 3) % 4], lines[i]);
    if (p === null) return null;
    // a refined corner far from its coarse vertex means the lines are unreliable
    const ref = quad[i];
    const edge = Math.min(
      Math.hypot(quad[(i + 1) % 4][0] - ref[0], quad[(i + 1) % 4][1] - ref[1]),
      Math.hypot(quad[(i + 3) % 4][0] - ref[0], quad[(i + 3) % 4][1] - ref[1]));
    if (Math.hypot(p[0] - ref[0], p[1] - ref[1]) > 0.25 * edge + 3) return null;
    corners.push(p);
  }
  whites.sort((x, y) => x - y);
  return {corners, support: mean, white: whites[whites.length >> 1]};
};

// edge model: robust line + an optional quadratic bow. A hand-held or slightly curled print
// bows, and straight lines fitted through the middle of a curved edge meet outside the real
// corners. The quadratic is only kept when its sag is significant, so straight edges (and the
// noise on them) reduce to the plain line.
const MIN_EDGE_SAG = 0.35; // px
const fitEdgeCurve = (points, edgeLength) => {
  const line = fitLineRobust(points);
  const nx = -line.dy, ny = line.dx;
  // inliers in the line frame: t along, o across
  const ts = [], os = [];
  for (const [x, y] of points) {
    const o = (x - line.px) * nx + (y - line.py) * ny;
    if (Math.abs(o) > 2) continue;
    ts.push((x - line.px) * line.dx + (y - line.py) * line.dy);
    os.push(o);
  }
  const curve = {...line, a: 0, b: 0, c: 0};
  if (ts.length < 12) return curve;
  // least squares o = a + b t + c t^2 (t scaled for conditioning)
  const scale = edgeLength / 2;
  let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0, r0 = 0, r1 = 0, r2 = 0;
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i] / scale, t2 = t * t, o = os[i];
    s0 += 1; s1 += t; s2 += t2; s3 += t2 * t; s4 += t2 * t2;
    r0 += o; r1 += o * t; r2 += o * t2;
  }
  const det3 = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
    - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const M = [[s0, s1, s2], [s1, s2, s3], [s2, s3, s4]];
  const D = det3(M);
  if (Math.abs(D) < 1e-9) return curve;
  const solve = (col) => {
    const m = M.map((row) => row.slice());
    for (let r = 0; r < 3; r++) m[r][col] = [r0, r1, r2][r];
    return det3(m) / D;
  };
  const a = solve(0), b = solve(1), c = solve(2);
  // sag over the sampled span (t in [-1, 1] after scaling); keep only a meaningful, sane bow
  const sag = Math.abs(c);
  if (sag < MIN_EDGE_SAG || sag > 0.05 * edgeLength) return curve;
  return {...line, a, b: b / scale, c: c / (scale * scale)};
};

// point and tangent of an edge curve at parameter t
const curvePoint = (e, t) => {
  const o = e.a + e.b * t + e.c * t * t;
  return [e.px + t * e.dx - o * e.dy, e.py + t * e.dy + o * e.dx];
};
const curveTangent = (e, t) => {
  const s = e.b + 2 * e.c * t;
  const tx = e.dx - s * e.dy, ty = e.dy + s * e.dx;
  const l = Math.hypot(tx, ty);
  return [tx / l, ty / l];
};

// corner between two edge curves: start from the line intersection, then intersect the
// curves' tangent lines at the current estimate (converges in a few steps)
const intersectEdgeCurves = (e1, e2) => {
  let p = intersectLines(e1, e2);
  if (p === null) return null;
  if (e1.c === 0 && e2.c === 0 && e1.a === 0 && e2.a === 0) return p;
  for (let iter = 0; iter < 4; iter++) {
    const t1 = (p[0] - e1.px) * e1.dx + (p[1] - e1.py) * e1.dy;
    const t2 = (p[0] - e2.px) * e2.dx + (p[1] - e2.py) * e2.dy;
    const q1 = curvePoint(e1, t1), d1 = curveTangent(e1, t1);
    const q2 = curvePoint(e2, t2), d2 = curveTangent(e2, t2);
    const next = intersectLines({px: q1[0], py: q1[1], dx: d1[0], dy: d1[1]}, {px: q2[0], py: q2[1], dx: d2[0], dy: d2[1]});
    if (next === null) return p;
    p = next;
  }
  return p;
};

// the interior of a white-bordered print is never uniformly white: sample the central region
// through the square→quad homography and require some samples clearly differ from the border
const hasContent = (corners, white, {bright, chroma}, width, height) => {
  const H = squareToQuad(corners);
  if (H === null) return false;
  let content = 0, total = 0;
  const G = 9;
  for (let j = 0; j < G; j++) {
    for (let i = 0; i < G; i++) {
      const u = 0.25 + 0.5 * (i + 0.5) / G, v = 0.25 + 0.5 * (j + 0.5) / G;
      const w = H[6] * u + H[7] * v + 1;
      const x = Math.round((H[0] * u + H[1] * v + H[2]) / w);
      const y = Math.round((H[3] * u + H[4] * v + H[5]) / w);
      if (x < 0 || y < 0 || x >= width || y >= height) continue;
      total++;
      const idx = y * width + x;
      if (bright[idx] < 0.93 * white || chroma[idx] > 0.08 * bright[idx]) content++;
    }
  }
  return total > 0 && content / total >= MIN_CONTENT_FRACTION;
};

// homography mapping the unit square (0,0),(1,0),(1,1),(0,1) to the 4 quad corners
// (Heckbert), as 8 coefficients [a b c d e f g h] with i = 1
const squareToQuad = (q) => {
  const [x0, y0] = q[0], [x1, y1] = q[1], [x2, y2] = q[2], [x3, y3] = q[3];
  const dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2;
  const sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3;
  const den = dx1 * dy2 - dx2 * dy1;
  if (Math.abs(den) < 1e-9) return null;
  const g = (sx * dy2 - dx2 * sy) / den;
  const h = (dx1 * sy - sx * dy1) / den;
  return [x1 - x0 + g * x1, x3 - x0 + h * x3, x0, y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h];
};

// ---------------------------------------------------------------------------------------------
// geometry helpers

// Andrew monotone chain, returns hull vertices in counter-clockwise order (math coords)
const convexHull = (points) => {
  points.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  if (points.length <= 3) return points.slice();
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of points) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = points.length - 1; i >= 0; i--) {
    const p = points[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
};

// reduce a convex polygon to 4 vertices by repeatedly removing the vertex whose
// neighbour triangle has the smallest area (least significant corner)
const simplifyToQuad = (hull) => {
  const polygon = hull.slice();
  while (polygon.length > 4) {
    let minTriangleArea = Infinity;
    let minIndex = 0;
    for (let i = 0; i < polygon.length; i++) {
      const prev = polygon[(i + polygon.length - 1) % polygon.length];
      const current = polygon[i];
      const next = polygon[(i + 1) % polygon.length];
      const triangleArea = Math.abs(
        (current[0] - prev[0]) * (next[1] - prev[1]) - (current[1] - prev[1]) * (next[0] - prev[0])
      );
      if (triangleArea < minTriangleArea) {
        minTriangleArea = triangleArea;
        minIndex = i;
      }
    }
    polygon.splice(minIndex, 1);
  }
  return polygon;
};

const polygonArea = (polygon) => {
  let area = 0;
  for (let i = 0; i < polygon.length; i++) {
    const [x1, y1] = polygon[i];
    const [x2, y2] = polygon[(i + 1) % polygon.length];
    area += x1 * y2 - x2 * y1;
  }
  return area / 2;
};

// legacy sub-pixel corner refinement: robust line fit to the hull points of each quad edge,
// intersect adjacent lines (hull corners are quantized to the analysis grid)
const refineCornersFromHull = (hull, quad) => {
  const cornerIndexes = quad.map((corner) => hull.findIndex((p) => p === corner));
  if (cornerIndexes.includes(-1)) return quad;
  const lines = [];
  for (let i = 0; i < 4; i++) {
    const from = cornerIndexes[i];
    const to = cornerIndexes[(i + 1) % 4];
    const edgePoints = [];
    for (let j = from; ; j = (j + 1) % hull.length) {
      edgePoints.push(hull[j]);
      if (j === to) break;
    }
    lines.push(fitLineRobust(edgePoints));
  }
  const refined = [];
  for (let i = 0; i < 4; i++) {
    const intersection = intersectLines(lines[(i + 3) % 4], lines[i]);
    refined.push(intersection !== null ? intersection : quad[i]);
  }
  return refined;
};

// total least squares line fit, returns {px, py, dx, dy} (point + unit direction)
const fitLine = (points) => {
  let meanX = 0, meanY = 0;
  for (const [x, y] of points) { meanX += x; meanY += y; }
  meanX /= points.length;
  meanY /= points.length;
  let sxx = 0, sxy = 0, syy = 0;
  for (const [x, y] of points) {
    const dx = x - meanX;
    const dy = y - meanY;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  return {px: meanX, py: meanY, dx: Math.cos(angle), dy: Math.sin(angle)};
};

// perpendicular distance from a point to a fitted line
const lineResidual = (line, x, y) => Math.abs((x - line.px) * line.dy - (y - line.py) * line.dx);

// robust edge fit: fit all points, drop those whose perpendicular residual is a clear outlier
// (background bleed / occlusion contaminates part of an edge), then refit on the inliers.
// Keeps at least 60% of the points and never fewer than 4, so a clean edge is left untouched.
const fitLineRobust = (points) => {
  if (points.length < 4) return fitLine(points);
  let line = fitLine(points);
  for (let pass = 0; pass < 3; pass++) {
    const residuals = points.map(([x, y]) => lineResidual(line, x, y));
    const sorted = residuals.slice().sort((a, b) => a - b);
    const median = sorted[sorted.length >> 1];
    const cutoff = Math.max(0.75, 3 * median);
    const inliers = points.filter((_, i) => residuals[i] <= cutoff);
    if (inliers.length === points.length) break;
    if (inliers.length < Math.max(4, points.length * 0.6)) break;
    line = fitLine(inliers);
    points = inliers;
  }
  return line;
};

const intersectLines = (l1, l2) => {
  const denominator = l1.dx * l2.dy - l1.dy * l2.dx;
  if (Math.abs(denominator) < 1e-9) return null;
  const t = ((l2.px - l1.px) * l2.dy - (l2.py - l1.py) * l2.dx) / denominator;
  return [l1.px + t * l1.dx, l1.py + t * l1.dy];
};

// order the 4 corners clockwise in image coords (y down), starting from the top-left-most
const orderClockwise = (quad) => {
  const centerX = (quad[0][0] + quad[1][0] + quad[2][0] + quad[3][0]) / 4;
  const centerY = (quad[0][1] + quad[1][1] + quad[2][1] + quad[3][1]) / 4;
  const sorted = quad.slice().sort((a, b) =>
    Math.atan2(a[1] - centerY, a[0] - centerX) - Math.atan2(b[1] - centerY, b[0] - centerX)
  );
  // atan2 ascending = clockwise when y points down; start at the corner closest to top-left
  let startIndex = 0;
  let minSum = Infinity;
  for (let i = 0; i < 4; i++) {
    const sum = sorted[i][0] + sorted[i][1];
    if (sum < minSum) {
      minSum = sum;
      startIndex = i;
    }
  }
  const ordered = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = sorted[(startIndex + i) % 4];
    ordered.push({x, y});
  }
  return ordered;
};

export {
  detectQuads,
  whiteMask,
  quadComponents,
}
