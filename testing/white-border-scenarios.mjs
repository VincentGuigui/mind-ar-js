// Use-case catalog for white-border tracking QA.
//
// Each scenario models a real situation a POPcard viewer meets: how the card is presented
// (held in hand, on a table, pinned on a wall/board, outdoors, next to other prints), what the
// camera does (anti-aliasing from the analysis downscale, motion blur, defocus, vignetting,
// noise, under/over-exposure, far/near), the light (cast shadow, glossy glare, coloured LEDs,
// tungsten) and the physical card (rounded corners, bowing, thin border, partly out of frame).
//
// expect:
//   'track'  — must be detected, worst corner error <= tol px (pose then follows)
//   'limit'  — a documented limitation: reported, never fails the run (see `why`)
//   'safe'   — the honest hard cases: may be missed, but must NEVER lock onto something else
//              (a detection is only allowed within tol of the true card)
//   'reject' — no card (or a wrong one): must not be detected
// signature: true → the tracker gets the card's 27-number content signature (as the Creator
//   provides for whiteBorder cards), enabling false-positive rejection.

// realistic baseline: 3x3 supersampling = a camera frame area-downscaled to the 480px
// analysis size (soft, anti-aliased edges, like the real pipeline sees)
const R = {aa: 3};

export const SCENARIOS = [
  // ---- reference -----------------------------------------------------------------------
  {id: 'ref-frontal', group: 'reference', desc: 'frontal, cluttered background', params: {...R}, expect: 'track', tol: 1.5},
  {id: 'ref-tilted', group: 'reference', desc: 'tilt 25/20, rot 15', params: {...R, tiltX: 25, tiltY: 20, rotZ: 15}, expect: 'track', tol: 1.5},

  // ---- held in hand ----------------------------------------------------------------------
  {id: 'hand-thumb-corner', group: 'hand', desc: 'thumb over the bottom-left corner',
    params: {...R, rotZ: -8, fingers: [{tip: [0.1, 0.86], angle: 120, width: 0.13, length: 0.6}]}, expect: 'track', tol: 3},
  {id: 'hand-fingers-edge', group: 'hand', desc: 'two fingers over the left edge',
    params: {...R, rotZ: 6, fingers: [{tip: [0.05, 0.32], angle: 185, width: 0.09, length: 0.5}, {tip: [0.05, 0.6], angle: 178, width: 0.09, length: 0.5}]}, expect: 'track', tol: 3},
  {id: 'hand-thumb-bottom', group: 'hand', desc: 'thumb across the bottom edge, mid',
    params: {...R, tiltX: 15, fingers: [{tip: [0.48, 0.9], angle: 95, width: 0.12, length: 0.6}]}, expect: 'track', tol: 3},

  // ---- surfaces / backgrounds -------------------------------------------------------------
  {id: 'surface-white-wall', group: 'surface', desc: 'pinned on a white wall',
    params: {...R, background: 'white'}, expect: 'track', tol: 2},
  {id: 'surface-white-table-oblique', group: 'surface', desc: 'lying on a white table, 50° oblique',
    params: {...R, background: 'white', tiltX: 50, distance: 160}, expect: 'track', tol: 2.5},
  {id: 'surface-wood-oblique', group: 'surface', desc: 'on a wooden table, 45° oblique',
    params: {...R, background: 'wood', tiltX: 45, rotZ: 10}, expect: 'track', tol: 2},
  {id: 'surface-outdoor-haze', group: 'surface', desc: 'outdoors, bright hazy sky behind (real-photo failure mode)',
    params: {...R, background: 'sky', content: 'sky', offsetY: -8, rotZ: -5}, expect: 'track', tol: 2.5},
  {id: 'surface-tiles', group: 'surface', desc: 'against white kitchen tiles',
    params: {...R, background: 'tiles', distance: 200}, expect: 'track', tol: 2},
  {id: 'surface-paper-shadow', group: 'surface', desc: 'lying on a white sheet, thin contact shadow',
    params: {...R, background: 'wood', paperUnder: {rect: [-0.25, -0.3, 1.3, 1.4], edgeShadow: 1.5}, distance: 200}, expect: 'track', tol: 2.5},
  {id: 'surface-paper-noshadow-sig', group: 'surface', desc: 'lying on a white sheet, no contact shadow, signature on',
    params: {...R, background: 'wood', paperUnder: {rect: [-0.25, -0.3, 1.3, 1.4]}, distance: 200}, signature: true, expect: 'safe', tol: 3},
  {id: 'surface-paper-noshadow', group: 'surface', desc: 'lying on a white sheet, no contact shadow, no signature',
    params: {...R, background: 'wood', paperUnder: {rect: [-0.25, -0.3, 1.3, 1.4]}, distance: 200}, expect: 'limit', tol: 3,
    why: 'border and sheet are the same white with no edge between them: the outline is invisible, and the sheet (card content inside it) is a plausible card. The content signature (always set by POPcard) rejects it.'},
  {id: 'surface-board-sig', group: 'surface', desc: 'bulletin board with A4 sheets (ratio ~0.707), signature on',
    params: {...R, background: 'board', distance: 260, offsetX: 5}, signature: true, expect: 'track', tol: 2},
  {id: 'surface-board-nosig', group: 'surface', desc: 'bulletin board with A4 sheets, no signature',
    params: {...R, background: 'board', distance: 260, offsetX: 5}, expect: 'safe', tol: 2},
  {id: 'surface-two-cards-sig', group: 'surface', desc: 'two prints side by side, signature picks the right one',
    params: {...R, background: 'wood', distance: 300, offsetX: 55, extraCards: [{offsetX: -60, distance: 300, content: 'dark'}]}, signature: true, expect: 'track', tol: 2},

  // ---- content -----------------------------------------------------------------------------
  {id: 'content-bright', group: 'content', desc: 'pale/overexposed print (snow scene)',
    params: {...R, content: 'bright'}, expect: 'track', tol: 2},
  {id: 'content-white-zones', group: 'content', desc: 'large white zones touching the border',
    params: {...R, content: 'whiteZones', rotZ: 12}, expect: 'track', tol: 2},

  // ---- camera / optics ----------------------------------------------------------------------
  {id: 'optics-motion-6', group: 'optics', desc: 'horizontal motion blur 6px',
    params: {...R, motionBlur: {length: 6, angle: 0}}, expect: 'track', tol: 2.5},
  {id: 'optics-motion-12', group: 'optics', desc: 'diagonal motion blur 12px',
    params: {...R, rotZ: 10, motionBlur: {length: 12, angle: 35}}, expect: 'track', tol: 4},
  {id: 'optics-defocus', group: 'optics', desc: 'out of focus (blur radius 2px)',
    params: {...R, defocus: 2}, expect: 'track', tol: 2.5},
  {id: 'optics-vignette-noise', group: 'optics', desc: 'strong vignette + noise',
    params: {...R, vignette: 0.6, noise: 8, offsetX: 30}, expect: 'track', tol: 2},
  {id: 'optics-low-light', group: 'optics', desc: 'low light (35%) + heavy noise',
    params: {...R, lightLevel: 0.35, noise: 12}, expect: 'track', tol: 3},
  {id: 'optics-overexposed', group: 'optics', desc: 'overexposed (140%, clipped)',
    params: {...R, lightLevel: 1.4}, expect: 'track', tol: 2},
  {id: 'optics-far-thin', group: 'optics', desc: 'far away with a thin border (3%)',
    params: {...R, distance: 420, borderFrac: 0.03}, expect: 'track', tol: 2},
  {id: 'optics-near', group: 'optics', desc: 'very close, card fills the frame',
    params: {...R, distance: 108}, expect: 'track', tol: 2},
  {id: 'optics-cropped', group: 'optics', desc: 'partly out of frame (right side cut)',
    params: {...R, offsetX: 98}, expect: 'safe', tol: 3},

  // ---- lighting -----------------------------------------------------------------------------
  {id: 'light-hard-shadow', group: 'lighting', desc: 'hard cast shadow across the card (30%)',
    params: {...R, shadow: {angle: 10, offset: 0.48, strength: 0.3, softness: 1}}, expect: 'track', tol: 2.5},
  {id: 'light-hard-shadow-deep', group: 'lighting', desc: 'hard cast shadow across the card (45%)',
    params: {...R, shadow: {angle: 10, offset: 0.48, strength: 0.45, softness: 1}}, expect: 'limit', tol: 2.5,
    why: 'a sharp shadow this deep puts the shadowed half of the border at the lit background level: no global white level isolates the whole ring.'},
  {id: 'light-soft-shadow', group: 'lighting', desc: 'soft diagonal shadow (phone/hand)',
    params: {...R, shadow: {angle: 40, offset: 0.55, strength: 0.4, softness: 14}}, expect: 'track', tol: 2.5},
  {id: 'light-glare-content', group: 'lighting', desc: 'glossy glare on the picture',
    params: {...R, glare: {nu: 0.6, nv: 0.4, radius: 0.15, strength: 0.9}}, expect: 'track', tol: 2},
  {id: 'light-glare-border', group: 'lighting', desc: 'glossy glare over a corner + border',
    params: {...R, glare: {nu: 0.95, nv: 0.08, radius: 0.12, strength: 1.0}}, expect: 'track', tol: 2.5},
  {id: 'light-blue-led', group: 'lighting', desc: 'cold blue LED cast',
    params: {...R, colorCast: [0.82, 0.95, 1.2], lightLevel: 0.85}, expect: 'track', tol: 2},
  {id: 'light-tungsten-dim', group: 'lighting', desc: 'dim tungsten (warm, 60%)',
    params: {...R, warmth: 1.0, lightLevel: 0.6, noise: 6}, expect: 'track', tol: 2.5},

  // ---- physical card ------------------------------------------------------------------------
  {id: 'card-rounded', group: 'card', desc: 'rounded corners (r = 4% width)',
    params: {...R, cornerRadius: 0.04, rotZ: 8}, expect: 'track', tol: 2},
  {id: 'card-bent', group: 'card', desc: 'bowing postcard (3% sag)',
    params: {...R, bend: 0.03}, expect: 'track', tol: 3},
  {id: 'card-steep-tilt', group: 'card', desc: 'steep perspective (tilt 60°)',
    params: {...R, tiltX: 60, distance: 150}, expect: 'track', tol: 2.5},
  {id: 'card-tilt-rot', group: 'card', desc: 'tilt Y 50° + rot 25°',
    params: {...R, tiltY: 50, rotZ: 25}, expect: 'track', tol: 2.5},

  // ---- negatives ----------------------------------------------------------------------------
  {id: 'neg-white-wall', group: 'negative', desc: 'white wall, no card',
    params: {...R, background: 'white', distance: 100000}, expect: 'reject'},
  {id: 'neg-tiles', group: 'negative', desc: 'white tiles, no card',
    params: {...R, background: 'tiles', distance: 100000}, expect: 'reject'},
  {id: 'neg-board-sig', group: 'negative', desc: 'A4 sheets only, signature on',
    params: {...R, background: 'board', distance: 100000}, signature: true, expect: 'reject'},
  {id: 'neg-wrong-card-sig', group: 'negative', desc: 'another print of the same size, signature on',
    params: {...R, background: 'wood', distance: 100000, extraCards: [{offsetX: 0, distance: 200, content: 'dark'}]}, signature: true, expect: 'reject'},
];
