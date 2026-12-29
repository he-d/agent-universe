// Agent Universe – small math, easing, random and noise helpers shared by the simulation.

export const TAU = Math.PI * 2;
export const DEG = Math.PI / 180;
/** Golden angle (≈ 137.5°) used for the spiral layouts. */
export const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
export const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
export const lerp = (a, b, t) => a + (b - a) * t;

export function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

export const easeOutCubic = (t) => 1 - (1 - t) * (1 - t) * (1 - t);
export const easeInCubic = (t) => t * t * t;
export const easeInQuad = (t) => t * t;
export const easeOutQuad = (t) => 1 - (1 - t) * (1 - t);
export const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
export const easeInOutSine = (t) => -(Math.cos(Math.PI * t) - 1) / 2;

/** Frame-rate independent exponential smoothing towards `target`. */
export function damp(current, target, lambda, dt) {
  return target + (current - target) * Math.exp(-lambda * dt);
}

/**
 * Exact critically damped spring step (never overshoots). `state` holds {x, v}; returns state.
 * omega ≈ 4 / settle time.
 */
export function springStep(state, target, omega, dt) {
  const x0 = state.x - target;
  const v0 = state.v;
  const e = Math.exp(-omega * dt);
  const k = v0 + omega * x0;
  state.x = target + (x0 + k * dt) * e;
  state.v = (v0 - omega * k * dt) * e;
  return state;
}

/** Rotate a 2D vector counter-clockwise (world convention: +x right, +y away from the camera). */
export function rotate2(x, y, angle, out) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  out.x = x * c - y * s;
  out.y = x * s + y * c;
  return out;
}

// ---------------------------------------------------------------------------------------------
// Deterministic randomness

/** Small, fast seeded PRNG returning floats in [0, 1). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a 32-bit hash of a string. */
export function hashString(text) {
  let h = 0x811c9dc5;
  const str = String(text);
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Mix two integers into a well distributed uint32. */
export function hash2(a, b) {
  let h = (a ^ Math.imul(b | 0, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** Stable pseudo random number in [0, 1) for a seed and a salt. */
export function seededUnit(seed, salt) {
  return hash2(seed >>> 0, salt) / 4294967296;
}

/** Exponentially distributed random value with the given mean. */
export function expRandom(random, mean) {
  return -Math.log(1 - random() * 0.999999) * mean;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

const encoder = new TextEncoder();

/** CRC-32 of the UTF-8 bytes of a string (same as Python's zlib.crc32). */
export function crc32(text) {
  const bytes = encoder.encode(String(text));
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------------------------
// Noise

/** Smooth 1D value noise in [-1, 1]. */
export function noise1(x, seed = 0) {
  const i = Math.floor(x);
  const f = x - i;
  const a = (hash2(seed, i) / 4294967296) * 2 - 1;
  const b = (hash2(seed, i + 1) / 4294967296) * 2 - 1;
  const u = f * f * f * (f * (f * 6 - 15) + 10);
  return a + (b - a) * u;
}

/** Fractal 1D noise in [-1, 1]. */
export function fbm1(x, seed = 0, octaves = 3) {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  let norm = 0;
  for (let o = 0; o < octaves; o++) {
    sum += amp * noise1(x * freq, seed + o * 1013);
    norm += amp;
    amp *= 0.5;
    freq *= 2.03;
  }
  return sum / norm;
}
