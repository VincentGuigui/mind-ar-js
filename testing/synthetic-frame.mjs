// Synthetic camera-frame renderer for white-border tracking QA.
//
// Renders an RGBA frame containing a white-bordered card at a configurable 3D pose
// (position, distance, in-plane rotation, tilt), with configurable border color/thickness,
// card content (photo-like, large white zones, dark), background (plain, cluttered, with an
// adversarial white rectangle), lighting (dimming, warm tint, gradient) and sensor noise.
// Returns the frame plus the ground truth: the projected outer corners of the card and the
// expected marker pose, so a tracker's output can be checked numerically.
//
// Pure JS (no DOM, no dependency): usable from Node tests and from a browser page
// (putImageData). Uses the same camera intrinsics convention as MindAR's Controller
// (vertical fov 45deg, principal point at the frame center; x right, y down, z forward).

// deterministic PRNG so tests are reproducible
const mulberry32 = (seed) => {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
};

const DEG = Math.PI / 180;

const matMul3 = (A, B) => {
  const C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      for (let k = 0; k < 3; k++) C[i][j] += A[i][k] * B[k][j];
  return C;
};

const inv3 = (m) => {
  const [a, b, c] = m[0], [d, e, f] = m[1], [g, h, i] = m[2];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) return null;
  return [
    [A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det],
  ];
};

const rotationMatrix = (rotZDeg, tiltXDeg, tiltYDeg) => {
  const cz = Math.cos(rotZDeg * DEG), sz = Math.sin(rotZDeg * DEG);
  const cx = Math.cos(tiltXDeg * DEG), sx = Math.sin(tiltXDeg * DEG);
  const cy = Math.cos(tiltYDeg * DEG), sy = Math.sin(tiltYDeg * DEG);
  const Rz = [[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]];
  const Rx = [[1, 0, 0], [0, cx, -sx], [0, sx, cx]];
  const Ry = [[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]];
  return matMul3(Ry, matMul3(Rx, Rz)); // in-plane rotation first, then tilts
};

// same convention as MindAR Controller
export const cameraIntrinsics = (width, height) => {
  const f = (height / 2) / Math.tan((45 / 2) * DEG);
  return [[f, 0, width / 2], [0, f, height / 2], [0, 0, 1]];
};

// content color at card-relative coordinates (nu, nv in 0..1), 0..255 per channel
const contentColor = (kind, nu, nv) => {
  switch (kind) {
    case 'whiteZones': {
      // photo-like pattern with a big white blob touching the border (worst case allowed by spec)
      if ((nu - 0.35) * (nu - 0.35) + (nv - 0.2) * (nv - 0.2) < 0.09) return [250, 250, 248];
      if (nu > 0.75 && nv > 0.55) return [252, 250, 250];
      // fallthrough to photo pattern
    }
    case 'photo': {
      const r = 110 + 90 * Math.sin(nu * 9.3) * Math.cos(nv * 6.1);
      const g = 100 + 80 * Math.sin(nu * 5.7 + 1.3) * Math.sin(nv * 8.2);
      const b = 120 + 90 * Math.cos(nu * 7.7) * Math.sin(nv * 4.9 + 0.6);
      return [r, g, b];
    }
    case 'dark':
    default:
      return [55, 50, 60];
  }
};

export const defaultParams = {
  width: 480,
  height: 270,
  ratio: 0.7,          // card outer height/width
  cardWidthUnits: 100, // card width in world units (arbitrary)
  distance: 180,       // camera→card distance in world units
  offsetX: 0,          // world units, right of the optical axis
  offsetY: 0,          // world units, below the optical axis
  rotZ: 0,             // in-plane rotation, degrees
  tiltX: 0,            // tilt around the horizontal axis, degrees
  tiltY: 0,            // tilt around the vertical axis, degrees
  borderFrac: 0.08,    // white border thickness relative to the card width
  borderColor: [255, 255, 255],
  content: 'photo',    // 'photo' | 'whiteZones' | 'dark' | 'bright' | 'sky'
  background: 'clutter', // 'plain' | 'clutter' | 'white' | 'wood' | 'sky' | 'tiles' | 'board'
  adversarialWhiteRect: false, // add a bright white rectangle of a very different ratio
  lightLevel: 1.0,     // global brightness multiplier (>1 = overexposed, clipped)
  warmth: 0,           // 0..1 warm tint (lowers blue, slightly lowers green)
  gradient: 0,         // 0..1 left-to-right lighting falloff
  noise: 0,            // 0..N gaussian-ish noise amplitude (in 0..255 units)
  seed: 1234,
  // ---- realism options (all off by default: existing tests render byte-identical frames) ----
  aa: 1,               // supersampling factor per axis: real frames are a camera image area-
                       // downscaled to the analysis size, so edges are anti-aliased, not stair-cased
  cornerRadius: 0,     // rounded card corners, fraction of the card width
  bend: 0,             // card bowing: edge sag as a fraction of the card height (curved edges)
  fingers: [],         // [{tip: [nu, nv], angle, width, length}] skin capsules in card space
                       // (nu/nv card-normalized, angle in degrees pointing from tip to hand,
                       // width/length as fractions of the card width) — a hand holding the card
  shadow: null,        // {angle, offset, strength, softness}: hard/soft cast shadow, image space
                       // (offset in 0..1 of the frame diagonal, softness in px)
  glare: null,         // {nu, nv, radius, strength}: glossy specular blob on the card
  vignette: 0,         // 0..1 radial darkening toward the frame corners
  colorCast: null,     // [r, g, b] channel multipliers (e.g. a bluish LED light)
  motionBlur: null,    // {length (px), angle (deg)}
  defocus: 0,          // box-blur radius in px (out of focus / too close)
  paperUnder: null,    // {rect: [nu0, nv0, nu1, nv1], color, edgeShadow}: a white sheet the
                       // card lies on (card space), with an optional thin contact shadow (card units)
  extraCards: [],      // [{offsetX, offsetY, rotZ, tiltX, tiltY, distance, content, ratio}]:
                       // other white-bordered cards in the frame (same print, different content)
  autoExposure: false, // phone-camera auto-exposure: scale the frame so its highlights sit just
                       // below clipping (gain clamped to 0.5..2.5; sensor noise is amplified by
                       // the gain). lightLevel then acts as an exposure bias / metering error.
};

// background color at image pixel (x, y); `rand`-free so supersampling is deterministic
const backgroundColor = (kind, x, y, width, height, clutterRects) => {
  const fy = y / height, fx = x / width;
  switch (kind) {
    case 'white': {
      // near-white painted wall / white table: bright and low chroma, but not paper-white
      const t = 3 * Math.sin(fx * 23.1 + fy * 7.3) * Math.cos(fy * 17.9 - fx * 3.1);
      return [226 + t, 224 + t, 219 + t];
    }
    case 'wood': {
      const grain = Math.sin((fy * 40 + Math.sin(fx * 6) * 2.2) * Math.PI) * 0.5 + 0.5;
      return [140 + 30 * grain, 92 + 20 * grain, 55 + 12 * grain];
    }
    case 'sky': {
      // outdoor haze like the real postcard photo: very bright, low-chroma top that fades into
      // a blurry, still fairly bright landscape with pale blobs (distant white buildings)
      const top = Math.max(0, 1 - fy * 1.6);
      let c = [170 + 70 * top, 180 + 62 * top, 192 + 52 * top];
      const blob = Math.max(0,
        Math.cos(fx * 31.0) * Math.cos(fy * 19.0) - 0.55) * 2.0;
      c = [c[0] + 40 * blob, c[1] + 40 * blob, c[2] + 36 * blob];
      return c;
    }
    case 'tiles': {
      // white kitchen tiles (square) with grey grout: many white squares of the wrong ratio
      const s = height / 4.2;
      const gx = ((x % s) + s) % s, gy = ((y % s) + s) % s;
      if (gx < 3 || gy < 3) return [150, 148, 145];
      return [238, 238, 236];
    }
    case 'board': {
      // cork bulletin board with pinned A4 sheets (ratio 0.707 landscape — close to a postcard)
      for (const r of clutterRects) {
        if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) return r.color.slice();
      }
      const t = Math.sin(fx * 90) * Math.sin(fy * 70) * 6;
      return [172 + t, 128 + t, 84 + t];
    }
    case 'plain':
    case 'clutter':
    default: {
      let c = [90 + 40 * fy, 88 + 35 * fy, 95 + 30 * fy];
      for (const r of clutterRects) {
        if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) { c = r.color.slice(); break; }
      }
      return c;
    }
  }
};

// card-space content colors for the extra kinds
const extraContentColor = (kind, nu, nv) => {
  if (kind === 'bright') {
    // pale pastel photo (snow scene, overexposed print): interior close to the border white
    return [225 + 20 * Math.sin(nu * 5), 228 + 18 * Math.cos(nv * 4), 232 + 15 * Math.sin(nu * 3 + nv)];
  }
  if (kind === 'sky') {
    // printed landscape with a bright sky band touching the top border
    if (nv < 0.35) return [232, 240, 248];
    return contentColor('photo', nu, nv);
  }
  return contentColor(kind, nu, nv);
};

// build the card model (homography + appearance) for one card pose
const buildCard = (p, width, height, pose) => {
  const K = cameraIntrinsics(width, height);
  const R = rotationMatrix(pose.rotZ, pose.tiltX, pose.tiltY);
  const W = p.cardWidthUnits;
  const Hc = W * pose.ratio;
  const t = [pose.offsetX, pose.offsetY, pose.distance];
  // homography card(0..W, 0..Hc, y down) -> pixels: H = K * [r1, r2, t'] with the card
  // centered on its own origin (t' places the card's top-left corner)
  const r1 = [R[0][0], R[1][0], R[2][0]];
  const r2 = [R[0][1], R[1][1], R[2][1]];
  const tPrime = [
    t[0] - r1[0] * W / 2 - r2[0] * Hc / 2,
    t[1] - r1[1] * W / 2 - r2[1] * Hc / 2,
    t[2] - r1[2] * W / 2 - r2[2] * Hc / 2,
  ];
  const Rt = [
    [r1[0], r2[0], tPrime[0]],
    [r1[1], r2[1], tPrime[1]],
    [r1[2], r2[2], tPrime[2]],
  ];
  const H = matMul3(K, Rt);
  return {H, Hinv: inv3(H), R, tPrime, W, Hc, content: pose.content};
};

// card-space coordinates of image point (x, y) for a card (null if behind the camera)
const toCard = (card, x, y) => {
  const m = card.Hinv;
  const u = m[0][0] * x + m[0][1] * y + m[0][2];
  const v = m[1][0] * x + m[1][1] * y + m[1][2];
  const w = m[2][0] * x + m[2][1] * y + m[2][2];
  if (w === 0) return null;
  return [u / w, v / w];
};

// is card point (cu, cv) on the card (honouring bend and rounded corners)? returns the
// bent-corrected v or null
const onCard = (card, cu, cv, bend, cornerRadius) => {
  const {W, Hc} = card;
  if (cu < 0 || cu > W) return null;
  // bowing: the card's top and bottom edges sag along u (a "smile"), corners stay put
  const v = bend > 0 ? cv - bend * Hc * Math.sin(Math.PI * cu / W) : cv;
  if (v < 0 || v > Hc) return null;
  if (cornerRadius > 0) {
    const r = cornerRadius * W;
    const ccx = cu < r ? r : (cu > W - r ? W - r : cu);
    const ccy = v < r ? r : (v > Hc - r ? Hc - r : v);
    if ((cu - ccx) * (cu - ccx) + (v - ccy) * (v - ccy) > r * r) return null;
  }
  return v;
};

const distToSegment = (px, py, ax, ay, bx, by) => {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
};

export function renderFrame(userParams = {}) {
  const p = {...defaultParams, ...userParams};
  const {width, height} = p;
  const primary = buildCard(p, width, height, {
    rotZ: p.rotZ, tiltX: p.tiltX, tiltY: p.tiltY, ratio: p.ratio,
    offsetX: p.offsetX, offsetY: p.offsetY, distance: p.distance, content: p.content,
  });
  const extras = (p.extraCards || []).map((e) => buildCard(p, width, height, {
    rotZ: 0, tiltX: 0, tiltY: 0, ratio: p.ratio, offsetX: 0, offsetY: 0,
    distance: p.distance, content: 'dark', ...e,
  }));
  const {W, Hc} = primary;

  const project = (u, v) => {
    const H = primary.H;
    const x = H[0][0] * u + H[0][1] * v + H[0][2];
    const y = H[1][0] * u + H[1][1] * v + H[1][2];
    const w = H[2][0] * u + H[2][1] * v + H[2][2];
    return {x: x / w, y: y / w};
  };
  const cornersGT = [project(0, 0), project(W, 0), project(W, Hc), project(0, Hc)]; // TL,TR,BR,BL

  const rand = mulberry32(p.seed);
  // background clutter: deterministic colored rectangles, some bright but none white+big
  const clutterRects = [];
  if (p.background === 'clutter') {
    for (let i = 0; i < 18; i++) {
      const bright = rand() < 0.3;
      clutterRects.push({
        x: rand() * width, y: rand() * height,
        w: (0.03 + rand() * 0.1) * width, h: (0.03 + rand() * 0.1) * height,
        color: bright
          ? [200 + rand() * 30, 190 + rand() * 30, 170 + rand() * 30]
          : [rand() * 180, rand() * 180, rand() * 180],
      });
    }
  } else if (p.background === 'board') {
    // pinned A4 sheets, landscape (h/w 0.707) and portrait, slightly off-white paper
    const sheets = [[0.03, 0.06, 0.24], [0.74, 0.08, 0.22], [0.70, 0.62, 0.25], [0.04, 0.60, 0.2]];
    sheets.forEach(([sx, sy, sw], i) => {
      const w = sw * width, h = (i % 2 === 0 ? 0.707 : 1.414) * w;
      clutterRects.push({x: sx * width, y: sy * height, w, h: Math.min(h, height * 0.36), color: [246, 246, 243]});
    });
  }
  if (p.adversarialWhiteRect) {
    // a pure-white rectangle with a very different aspect ratio (e.g. a strip of paper)
    clutterRects.push({x: width * 0.05, y: height * 0.75, w: width * 0.5, h: height * 0.08, color: [255, 255, 255]});
  }

  const bw = p.borderFrac * W; // border thickness in card units
  const glare = p.glare;
  const shade = (x, y) => {
    // returns [r, g, b, specular] before lighting; specular is added after lighting
    const cardUV = toCard(primary, x, y);
    // fingers lie on top of the card (card-space capsules, may extend past the card)
    if (cardUV && p.fingers.length) {
      for (const f of p.fingers) {
        const tx = f.tip[0] * W, ty = f.tip[1] * Hc;
        const a = f.angle * DEG;
        const bx = tx + Math.cos(a) * f.length * W, by = ty + Math.sin(a) * f.length * W;
        const d = distToSegment(cardUV[0], cardUV[1], tx, ty, bx, by);
        const r = f.width * W / 2;
        if (d < r) {
          const s = 0.78 + 0.22 * Math.cos((d / r) * Math.PI / 2);
          return [226 * s, 168 * s, 138 * s, 0];
        }
      }
    }
    if (cardUV) {
      const v = onCard(primary, cardUV[0], cardUV[1], p.bend, p.cornerRadius);
      if (v !== null) {
        const cu = cardUV[0];
        let c;
        if (cu < bw || cu > W - bw || v < bw || v > Hc - bw) {
          c = p.borderColor.slice();
        } else {
          c = extraContentColor(p.content, (cu - bw) / (W - 2 * bw), (v - bw) / (Hc - 2 * bw));
        }
        let spec = 0;
        if (glare) {
          const dx = cu / W - glare.nu, dy = v / Hc - glare.nv;
          spec = 255 * glare.strength * Math.exp(-(dx * dx + dy * dy) / (glare.radius * glare.radius));
        }
        return [c[0], c[1], c[2], spec];
      }
    }
    for (const card of extras) {
      const uv = toCard(card, x, y);
      if (!uv) continue;
      const v = onCard(card, uv[0], uv[1], 0, p.cornerRadius);
      if (v === null) continue;
      const cu = uv[0];
      const c = (cu < bw || cu > card.W - bw || v < bw || v > card.Hc - bw)
        ? p.borderColor.slice()
        : extraContentColor(card.content, (cu - bw) / (card.W - 2 * bw), (v - bw) / (card.Hc - 2 * bw));
      return [c[0], c[1], c[2], 0];
    }
    if (cardUV && p.paperUnder) {
      const [n0, m0, n1, m1] = p.paperUnder.rect;
      const nu = cardUV[0] / W, nv = cardUV[1] / Hc;
      if (nu >= n0 && nu <= n1 && nv >= m0 && nv <= m1) {
        const c = (p.paperUnder.color || [248, 248, 246]).slice();
        const es = p.paperUnder.edgeShadow || 0;
        if (es > 0) {
          // thin contact shadow just outside the card outline
          const ou = Math.max(0, -cardUV[0], cardUV[0] - W);
          const ov = Math.max(0, -cardUV[1], cardUV[1] - Hc);
          const d = Math.hypot(ou, ov);
          if (d < es) { const k = 1 - 0.22 * (1 - d / es); c[0] *= k; c[1] *= k; c[2] *= k; }
        }
        return [c[0], c[1], c[2], 0];
      }
    }
    const c = backgroundColor(p.background, x, y, width, height, clutterRects);
    return [c[0], c[1], c[2], 0];
  };

  const n = width * height;
  const buf = new Float64Array(n * 3);
  const aa = Math.max(1, Math.round(p.aa));
  const diag = Math.hypot(width, height);
  const cast = p.colorCast;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0, g = 0, b = 0, sp = 0;
      for (let sy = 0; sy < aa; sy++) {
        for (let sx = 0; sx < aa; sx++) {
          const c = aa === 1 ? shade(x, y) : shade(x + (sx + 0.5) / aa - 0.5, y + (sy + 0.5) / aa - 0.5);
          r += c[0]; g += c[1]; b += c[2]; sp += c[3];
        }
      }
      const k = 1 / (aa * aa);
      const c = [r * k, g * k, b * k];
      // lighting: global level, warm tint, left-to-right gradient, vignette, cast shadow
      const grad = 1 - p.gradient * (x / width) * 0.5;
      let level = p.lightLevel * grad;
      if (p.vignette > 0) {
        const dr = Math.hypot(x - width / 2, y - height / 2) / (diag / 2);
        level *= 1 - p.vignette * dr * dr;
      }
      if (p.shadow) {
        const a = p.shadow.angle * DEG;
        const s = (x * Math.cos(a) + y * Math.sin(a)) - p.shadow.offset * diag;
        const soft = Math.max(0.5, p.shadow.softness || 0.5);
        const inShadow = 1 / (1 + Math.exp(-s / soft));
        level *= 1 - p.shadow.strength * inShadow;
      }
      c[0] *= level;
      c[1] *= level * (1 - 0.08 * p.warmth);
      c[2] *= level * (1 - 0.35 * p.warmth);
      if (cast) { c[0] *= cast[0]; c[1] *= cast[1]; c[2] *= cast[2]; }
      const spec = sp * k;
      const o = (y * width + x) * 3;
      buf[o] = c[0] + spec; buf[o + 1] = c[1] + spec; buf[o + 2] = c[2] + spec;
    }
  }

  let img = buf;
  if (p.motionBlur && p.motionBlur.length > 1) img = lineBlur(img, width, height, p.motionBlur.length, p.motionBlur.angle);
  if (p.defocus > 0) img = boxBlur(img, width, height, p.defocus);
  let noiseGain = 1;
  if (p.autoExposure) {
    // meter on the 99.5th percentile of the brightest channel: highlights land at ~240
    const hist = new Uint32Array(1024);
    for (let i = 0; i < n; i++) {
      const v = Math.max(img[i * 3], img[i * 3 + 1], img[i * 3 + 2]);
      hist[Math.max(0, Math.min(1023, Math.round(v * 2)))]++;
    }
    let acc = 0, p995 = 255;
    for (let v = 0; v < 1024; v++) { acc += hist[v]; if (acc >= n * 0.995) { p995 = v / 2; break; } }
    const gain = Math.max(0.5, Math.min(2.5, 240 / Math.max(1, p995)));
    for (let i = 0; i < img.length; i++) img[i] *= gain;
    noiseGain = gain;
  }

  const rgba = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    let r = img[i * 3], g = img[i * 3 + 1], b = img[i * 3 + 2];
    // sensor noise after the optics (same rand() order as before: one draw pair per pixel)
    if (p.noise > 0) {
      const nz = (rand() + rand() - 1) * p.noise * noiseGain;
      r += nz; g += nz; b += nz;
    }
    rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = 255;
  }

  return {
    rgba, width, height,
    groundTruth: {
      corners: cornersGT,           // outer white-border quad TL,TR,BR,BL in pixels
      rotation: primary.R,          // marker rotation
      translation: primary.tPrime,  // marker (top-left corner) translation, world units
      cardWidthUnits: W,
      ratio: p.ratio,
    },
  };
}

// flat (fronto-parallel, unlit) appearance of the card in normalized coords — what the
// Creator fingerprints from the uploaded target; used to build reference content signatures
export function flatCardSampler(userParams = {}) {
  const p = {...defaultParams, ...userParams};
  return (nu, nv) => {
    const W = p.cardWidthUnits, Hc = W * p.ratio, bw = p.borderFrac * W;
    const cu = nu * W, cv = nv * Hc;
    if (cu < bw || cu > W - bw || cv < bw || cv > Hc - bw) return p.borderColor.slice();
    const c = extraContentColor(p.content, (cu - bw) / (W - 2 * bw), (cv - bw) / (Hc - 2 * bw));
    return c.map((v) => Math.max(0, Math.min(255, v)));
  };
}

// separable box blur, radius r px (defocus)
const boxBlur = (src, width, height, r) => {
  const tmp = new Float64Array(src.length);
  const out = new Float64Array(src.length);
  const R = Math.max(1, Math.round(r));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let ch = 0; ch < 3; ch++) {
        let s = 0, cnt = 0;
        for (let k = -R; k <= R; k++) {
          const xx = Math.min(width - 1, Math.max(0, x + k));
          s += src[(y * width + xx) * 3 + ch]; cnt++;
        }
        tmp[(y * width + x) * 3 + ch] = s / cnt;
      }
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let ch = 0; ch < 3; ch++) {
        let s = 0, cnt = 0;
        for (let k = -R; k <= R; k++) {
          const yy = Math.min(height - 1, Math.max(0, y + k));
          s += tmp[(yy * width + x) * 3 + ch]; cnt++;
        }
        out[(y * width + x) * 3 + ch] = s / cnt;
      }
    }
  }
  return out;
};

// linear motion blur along `angle` over `length` px (camera shake)
const lineBlur = (src, width, height, length, angle) => {
  const out = new Float64Array(src.length);
  const dx = Math.cos(angle * DEG), dy = Math.sin(angle * DEG);
  const steps = Math.max(2, Math.round(length));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0, g = 0, b = 0;
      for (let s = 0; s < steps; s++) {
        const t = s / (steps - 1) - 0.5;
        const xx = Math.min(width - 1, Math.max(0, Math.round(x + dx * t * length)));
        const yy = Math.min(height - 1, Math.max(0, Math.round(y + dy * t * length)));
        const o = (yy * width + xx) * 3;
        r += src[o]; g += src[o + 1]; b += src[o + 2];
      }
      const o = (y * width + x) * 3;
      out[o] = r / steps; out[o + 1] = g / steps; out[o + 2] = b / steps;
    }
  }
  return out;
};
