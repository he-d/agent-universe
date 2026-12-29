// Agent Universe – render contract (v1).
//
// The world simulation (world.js) builds one Scene per animation frame and the WebGL renderer
// (gfx/renderer.js) draws it. The renderer never mutates the scene and knows nothing about the
// network protocol. The world never touches WebGL. This file is the single source of truth for
// that boundary. Treat it as frozen: if you need more inputs, derive them on your side or read
// OPTIONAL fields with documented defaults.
//
// Conventions
// - Screen space: CSS pixels relative to the canvas, origin top-left, +x right, +y down.
// - Angles in radians. Positive = counter-clockwise AS SEEN ON SCREEN. Because screen +y points
//   down, rotating an offset (dx, dy) counter-clockwise by angle a gives:
//     dx' =  dx * cos(a) + dy * sin(a)
//     dy' = -dx * sin(a) + dy * cos(a)
// - Colours are linear-light RGB triples in 0..1 (NOT sRGB). Use the helpers at the bottom.
// - Producers may reuse arrays and objects between frames; consumers must not keep references
//   to them beyond the render() call.

export const CONTRACT_VERSION = 1;

/** Hard upper bounds the renderer must support in a single frame. The world never exceeds them. */
export const LIMITS = Object.freeze({
  stars: 64,
  planetsPerStar: 12, // the HUD may show a larger real sub-agent count
  blobsPerStar: 6,
  trailPoints: 40,
  orbitPoints: 96,
  hostColors: 8,
});

/** Supernova phase durations in seconds. The world drives the timeline with these values. */
export const NOVA_TIMING = Object.freeze({
  implode: 0.85, // sub-agents accelerate and collapse into the core
  eclipse: 0.7, // core scale drops to 0, the node space goes dark and silent
  burst: 1.2, // gamma-ray burst: vertical ray of blinding light in the host colour
  rebirth: 1.9, // the ray dissipates, the star calmly materializes back into idle
});

/** Host base colour convention shared by server (hex) and client: HSL(hue, 85 %, 62 %). */
export const HOST_SATURATION = 0.85;
export const HOST_LIGHTNESS = 0.62;

/**
 * @typedef {[number, number, number]} RGB  Linear-light RGB, 0..1 per channel.
 */

/**
 * @typedef {Object} NovaRender  Supernova sequence state of one star (null when inactive).
 * @property {'implode'|'eclipse'|'burst'|'rebirth'} phase
 * @property {number} t        0..1 progress inside the current phase (see NOVA_TIMING).
 * @property {number} elapsed  Seconds since the sequence started.
 * @property {number} burst    0..1 gamma-ray-burst envelope computed by the world (sharp attack,
 *                             smooth decay). Non-zero during 'burst' and the first part of 'rebirth'.
 *                             The renderer adds its own high-frequency flicker on top.
 * @property {number} void     0..1 strength of the local darkness around the node ("eclipse
 *                             silence"): the renderer darkens the background around the star.
 */

/**
 * @typedef {Object} BlobRender  A metaball blob. Only sub-agents that are currently detaching
 *   from or merging into the core are blobs. Planets in stable orbit are never blobs.
 * @property {number} x       Screen x (CSS px).
 * @property {number} y       Screen y (CSS px).
 * @property {number} radius  CSS px.
 * @property {number} blend   0..1 liquid bridging strength to the core (1 = fused into the core,
 *                            0 = separate sharp drop). Drives the smooth-min radius.
 * @property {RGB} color
 */

/**
 * @typedef {Object} StarRender  One session = one star.
 * @property {string} key         Stable id: hostId + "\n" + sessionId.
 * @property {number} x           Screen x of the core centre (CSS px).
 * @property {number} y           Screen y of the core centre (CSS px).
 * @property {number} depth       0 (nearest star) .. 1 (farthest star). Stars arrive sorted far → near.
 * @property {number} baseRadius  Nominal idle core radius in CSS px at the current zoom, without
 *                                breathing or state scaling. Size every effect (corona, accretion
 *                                disk, lens, beam, shockwave) relative to this value.
 * @property {number} radius      Current core radius in CSS px incl. breathing, waiting expansion,
 *                                implosion, eclipse and fade in/out (0 = no core).
 * @property {RGB} color          Host base colour.
 * @property {number} hue         Host hue in degrees 0..360.
 * @property {number} variant     0..1 stable per-session random (texture offsets, granulation, spikes).
 * @property {number} brightness  ~0.85..1.15 stable per-session brightness factor.
 * @property {number} idle        0..1 state weight: sharp edge, clean glow, slow breathing.
 * @property {number} working     0..1 state weight: swirling black-hole vortex, lenses background, pulls dust.
 * @property {number} waiting     0..1 state weight: dramatically expanded, erratic pulsing, demands attention.
 *                                idle + working + waiting ≈ 1 outside of nova sequences.
 * @property {number} pulse       0..1 instantaneous erratic pulse value (meaningful when waiting > 0).
 * @property {number} emission    0..1.5 overall light output (fade in/out, pre-collapse brightening, 0 = dark).
 * @property {number} spin        Accumulated vortex rotation angle (rad, CCW on screen), integrated by
 *                                the world so speed changes stay smooth. Grows while working.
 * @property {number} diskTilt    0..0.9 apparent flattening of the accretion disk:
 *                                minor/major axis ratio = 1 - diskTilt (0 = face-on circle).
 * @property {number} diskAngle   Screen rotation of the disk's major axis (rad, CCW).
 * @property {NovaRender|null} nova
 * @property {BlobRender[]} blobs Max LIMITS.blobsPerStar.
 * @property {number} highlight   0..1 hover/focus emphasis (subtle; never blurs the HUD).
 */

/**
 * @typedef {Object} PlanetRender  One sub-agent in orbit (not while it is a blob).
 * @property {string} key
 * @property {string} starKey
 * @property {number} x               Screen x (CSS px).
 * @property {number} y               Screen y (CSS px).
 * @property {number} radius          CSS px.
 * @property {number} zOrder          -1 = in front of its star, +1 = behind it. Passes smoothly
 *                                    through 0 at the star's limb plane. The renderer hides the parts
 *                                    of planets with zOrder > 0 that overlap the star core.
 * @property {RGB} color              Surface base colour.
 * @property {[number, number, number]} lightDir  Unit vector from the planet towards its star in
 *                                    view space (+x right, +y up, +z towards the viewer).
 * @property {RGB} lightColor         Star light colour.
 * @property {number} lightIntensity  0..2 (0 while the star is eclipsed, high during the GRB).
 * @property {number} alpha           0..1 fade.
 * @property {number} variant         0..1 stable random (bands, rotation, atmosphere).
 * @property {Float32Array} trail     Screen positions newest first [x0, y0, x1, y1, …] covering roughly
 *                                    the last 1.2 s of motion. Capacity LIMITS.trailPoints * 2.
 * @property {number} trailCount      Number of valid points in `trail`.
 */

/**
 * @typedef {Object} OrbitRender  Faint guide line of one planet's elliptical orbit.
 * @property {string} key          Same key as the planet.
 * @property {string} starKey
 * @property {Float32Array} points Closed polyline [x, y, front, …] with `count` samples, where
 *                                 front = +1 on the half nearer to the viewer and -1 on the far half
 *                                 (the renderer dims the far half and hides segments behind the core).
 * @property {number} count        Number of valid samples (≤ LIMITS.orbitPoints).
 * @property {RGB} color
 * @property {number} alpha        0..1 overall opacity (fades with its planet).
 */

/**
 * @typedef {Object} Scene
 * @property {number} time          Seconds since start, monotonic.
 * @property {number} dt            Seconds since the previous frame, clamped to ≤ 0.1.
 * @property {{width: number, height: number, dpr: number}} viewport  Canvas CSS size and devicePixelRatio.
 * @property {{x: number, y: number}} center  Screen position of the hidden universal centre: the pivot of
 *                                  the universal counter-clockwise rotation and of background parallax.
 * @property {number} rotation      Universal rotation angle (rad, CCW on screen, monotonic). Background
 *                                  layers rotate by depth-dependent fractions of it around `center`.
 * @property {{x: number, y: number}} parallax  Smoothed pointer offset, -1..1 per axis (0 = centred).
 *                                  Background layers shift by depth-dependent amounts.
 * @property {number} zoom          Camera zoom (1 = default framing). Background may scale subtly with it.
 * @property {number} flash         0..1 global exposure flash from gamma-ray bursts (clamped, already
 *                                  reduced when reducedMotion is true).
 * @property {boolean} reducedMotion  prefers-reduced-motion: calmer effects, no harsh flicker.
 * @property {StarRender[]} stars   Sorted far → near.
 * @property {PlanetRender[]} planets  Any order. The renderer groups them per star by zOrder.
 * @property {OrbitRender[]} orbits
 * @property {RGB[]} hostColors     Base colours of active hosts (optional nebula tint), ≤ LIMITS.hostColors.
 */

/**
 * @typedef {Object} RendererStats
 * @property {number} renderScale  Fraction of device pixels currently rendered (0.5..1).
 * @property {number} drawCalls
 * @property {number} quality      0..1
 */

/**
 * @typedef {Object} Renderer
 * @property {(scene: Scene) => void} render
 * @property {(cssWidth: number, cssHeight: number, dpr: number) => void} resize
 * @property {(quality: number) => void} setQuality  0 = lowest .. 1 = highest. The renderer maps it to
 *           render scale, nebula resolution, bloom mips and particle counts.
 * @property {() => RendererStats} stats
 * @property {() => void} dispose
 *
 * gfx/renderer.js exports:
 *   createRenderer(canvas: HTMLCanvasElement, options?: {onError?: (error: Error) => void}) => Renderer
 * It throws an Error whose `code` property is 'NO_WEBGL2' when WebGL2 is unavailable. The Canvas2D
 * fallback renderer exports the same function name and interface.
 */

// ---------------------------------------------------------------------------------------------
// Colour helpers (canonical for both sides of the contract)

/** sRGB channel 0..1 → linear 0..1. */
export function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** Linear channel 0..1 → sRGB 0..1. */
export function linearToSrgb(c) {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

/** HSL (hue in degrees, s and l in 0..1, interpreted in sRGB like CSS) → linear RGB. */
export function hslToLinearRgb(h, s, l) {
  const hue = (((h % 360) + 360) % 360) / 360;
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const channel = (t) => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return [srgbToLinear(channel(hue + 1 / 3)), srgbToLinear(channel(hue)), srgbToLinear(channel(hue - 1 / 3))];
}

/** "#rrggbb" or "#rgb" → linear RGB. */
export function hexToLinearRgb(hex) {
  let value = String(hex).trim().replace(/^#/, '');
  if (value.length === 3) value = value.split('').map((ch) => ch + ch).join('');
  const n = Number.parseInt(value, 16);
  if (value.length !== 6 || Number.isNaN(n)) return [1, 1, 1];
  return [srgbToLinear(((n >> 16) & 255) / 255), srgbToLinear(((n >> 8) & 255) / 255), srgbToLinear((n & 255) / 255)];
}

/** Host base colour (linear RGB) for a hue, matching the server's hex convention. */
export function hostColorLinear(hue) {
  return hslToLinearRgb(hue, HOST_SATURATION, HOST_LIGHTNESS);
}

// ---------------------------------------------------------------------------------------------
// Factories with defaults (use them so optional fields are always present)

/** @returns {Scene} */
export function createScene() {
  return {
    time: 0,
    dt: 0,
    viewport: { width: 1, height: 1, dpr: 1 },
    center: { x: 0, y: 0 },
    rotation: 0,
    parallax: { x: 0, y: 0 },
    zoom: 1,
    flash: 0,
    reducedMotion: false,
    stars: [],
    planets: [],
    orbits: [],
    hostColors: [],
  };
}

/** @returns {StarRender} */
export function createStar(key) {
  return {
    key,
    x: 0,
    y: 0,
    depth: 0.5,
    baseRadius: 16,
    radius: 16,
    color: [1, 1, 1],
    hue: 0,
    variant: 0.5,
    brightness: 1,
    idle: 1,
    working: 0,
    waiting: 0,
    pulse: 0,
    emission: 1,
    spin: 0,
    diskTilt: 0.6,
    diskAngle: 0,
    nova: null,
    blobs: [],
    highlight: 0,
  };
}

/** @returns {PlanetRender} */
export function createPlanet(key, starKey) {
  return {
    key,
    starKey,
    x: 0,
    y: 0,
    radius: 4,
    zOrder: -1,
    color: [0.5, 0.5, 0.5],
    lightDir: [0, 0, 1],
    lightColor: [1, 1, 1],
    lightIntensity: 1,
    alpha: 1,
    variant: 0.5,
    trail: new Float32Array(LIMITS.trailPoints * 2),
    trailCount: 0,
  };
}

/** @returns {OrbitRender} */
export function createOrbit(key, starKey) {
  return {
    key,
    starKey,
    points: new Float32Array(LIMITS.orbitPoints * 3),
    count: 0,
    color: [1, 1, 1],
    alpha: 0.15,
  };
}

/**
 * Development aid: returns a list of human-readable contract violations (empty = fine).
 * Cheap enough to call occasionally, not meant for every frame in production.
 * @param {Scene} scene
 * @returns {string[]}
 */
export function validateScene(scene) {
  const problems = [];
  const finite = (value, label) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) problems.push(`${label} is not a finite number`);
  };
  const unit = (value, label, max = 1) => {
    finite(value, label);
    if (value < -1e-6 || value > max + 1e-6) problems.push(`${label}=${value} outside 0..${max}`);
  };
  const rgb = (value, label) => {
    if (!Array.isArray(value) || value.length !== 3) problems.push(`${label} must be [r, g, b]`);
    else value.forEach((c, i) => finite(c, `${label}[${i}]`));
  };
  if (!scene || typeof scene !== 'object') return ['scene missing'];
  finite(scene.time, 'time');
  finite(scene.dt, 'dt');
  finite(scene.rotation, 'rotation');
  unit(scene.flash, 'flash');
  if (!Array.isArray(scene.stars) || scene.stars.length > LIMITS.stars) problems.push('stars missing or too many');
  for (const s of scene.stars || []) {
    const p = `star ${JSON.stringify(s.key)}`;
    for (const f of ['x', 'y', 'baseRadius', 'radius', 'spin', 'diskAngle', 'hue']) finite(s[f], `${p}.${f}`);
    for (const f of ['depth', 'variant', 'idle', 'working', 'waiting', 'pulse', 'highlight']) unit(s[f], `${p}.${f}`);
    unit(s.emission, `${p}.emission`, 1.5);
    unit(s.diskTilt, `${p}.diskTilt`, 0.9);
    rgb(s.color, `${p}.color`);
    if (!Array.isArray(s.blobs) || s.blobs.length > LIMITS.blobsPerStar) problems.push(`${p}.blobs missing or too many`);
    if (s.nova && !['implode', 'eclipse', 'burst', 'rebirth'].includes(s.nova.phase)) problems.push(`${p}.nova.phase invalid`);
  }
  for (const pl of scene.planets || []) {
    const p = `planet ${JSON.stringify(pl.key)}`;
    for (const f of ['x', 'y', 'radius', 'zOrder']) finite(pl[f], `${p}.${f}`);
    unit(pl.alpha, `${p}.alpha`);
    unit(pl.lightIntensity, `${p}.lightIntensity`, 2);
    rgb(pl.color, `${p}.color`);
    if (!(pl.trail instanceof Float32Array) || pl.trailCount > pl.trail.length / 2) problems.push(`${p}.trail invalid`);
  }
  for (const o of scene.orbits || []) {
    if (!(o.points instanceof Float32Array) || o.count > o.points.length / 3) problems.push(`orbit ${JSON.stringify(o.key)} points invalid`);
  }
  return problems;
}
