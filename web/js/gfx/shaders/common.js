// Agent Universe – GLSL shared by all passes: header/defines, hashing, noise and the accessors for
// the per-frame data textures written by pack.js.

import { STAR_TEXELS, PLANET_TEXELS, ORBIT_TEXELS, SPIN_PERIOD, SHOCK_DURATION, SHOCK_REACH, SIZES } from '../pack.js';

const f = (v) => (Number.isInteger(v) ? `${v}.0` : String(v));

/**
 * Builds the shader prologue. `hdrOut` scales every scene colour so that RGBA8 fallback targets
 * keep some highlight headroom (the composite pass divides it out again).
 */
export function header({ hdrOut = 1, lensEncoded = false } = {}) {
  return `#version 300 es
#define HDR_OUT ${f(hdrOut)}
#define LENS_ENCODED ${lensEncoded ? 1 : 0}
#define STAR_TEXELS ${STAR_TEXELS}
#define PLANET_TEXELS ${PLANET_TEXELS}
#define ORBIT_TEXELS ${ORBIT_TEXELS}
#define SPIN_PERIOD ${f(SPIN_PERIOD)}
#define SHOCK_DURATION ${f(SHOCK_DURATION)}
#define SHOCK_REACH ${f(SHOCK_REACH)}
#define HOLE_FRAC ${f(SIZES.hole)}
#define DISK_OUTER ${f(SIZES.diskOuter)}
#define LENS_REACH ${f(SIZES.lens)}
#define VOID_REACH ${f(SIZES.voidReach)}
// Lens map range for the RGBA8 fallback encoding (CSS px).
#define LENS_RANGE 160.0
precision highp float;
precision highp int;
precision highp sampler2D;
`;
}

export const COMMON = /* glsl */ `
#define PI 3.141592653589793
#define TAU 6.283185307179586

// ---- hashing ------------------------------------------------------------------------------
// Per-pixel work uses Dave Hoskins' float "hash without sine" (MIT): cheap everywhere, whereas
// 32-bit integer multiplies are emulated on many iGPUs. Inputs stay well below 1e4 in magnitude.
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
vec2 hash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}
// Integer PCG for per-vertex / per-instance randomness (statistically stronger, used sparingly).
uint pcg(uint v) {
  uint s = v * 747796405u + 2891336453u;
  uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
float unorm(uint h) { return float(h >> 8u) * (1.0 / 16777216.0); }

/** Smooth value noise 0..1 (4 hashes, no trigonometry) for low-frequency density fields. */
float vnoise(vec2 x) {
  vec2 i = floor(x);
  vec2 fr = x - i;
  vec2 u = fr * fr * (3.0 - 2.0 * fr);
  float a = hash12(i);
  float b = hash12(i + vec2(1.0, 0.0));
  float d = hash12(i + vec2(0.0, 1.0));
  float e = hash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(d, e, u.x), u.y);
}

// ---- 2D gradient noise (quintic), range about [-0.7, 0.7] --------------------------------------
vec2 grad2(vec2 c) { return hash22(c) * 2.0 - 1.0; }
float gnoise(vec2 x) {
  vec2 i = floor(x);
  vec2 fr = x - i;
  vec2 u = fr * fr * fr * (fr * (fr * 6.0 - 15.0) + 10.0);
  float a = dot(grad2(i), fr);
  float b = dot(grad2(i + vec2(1.0, 0.0)), fr - vec2(1.0, 0.0));
  float d = dot(grad2(i + vec2(0.0, 1.0)), fr - vec2(0.0, 1.0));
  float e = dot(grad2(i + vec2(1.0, 1.0)), fr - vec2(1.0, 1.0));
  return 1.25 * mix(mix(a, b, u.x), mix(d, e, u.x), u.y);
}
float fbm(vec2 p, int octaves) {
  float sum = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 7; i++) {
    if (i >= octaves) break;
    sum += amp * gnoise(p);
    p = mat2(1.6, 1.2, -1.2, 1.6) * p + vec2(11.3, 7.9);
    amp *= 0.5;
  }
  return sum;
}

// ---- 3D simplex noise, range about [-1, 1] --------------------------------------------------
// Ashima Arts / Stefan Gustavson, MIT licence (https://github.com/ashima/webgl-noise).
vec3 mod289(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec4 mod289(vec4 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec4 permute(vec4 x) { return mod289(((x * 34.0) + 10.0) * x); }
float snoise(vec3 v) {
  const vec2 C = vec2(1.0 / 6.0, 1.0 / 3.0);
  vec3 i = floor(v + dot(v, C.yyy));
  vec3 x0 = v - i + dot(i, C.xxx);
  vec3 g = step(x0.yzx, x0.xyz);
  vec3 l = 1.0 - g;
  vec3 i1 = min(g.xyz, l.zxy);
  vec3 i2 = max(g.xyz, l.zxy);
  vec3 x1 = x0 - i1 + C.xxx;
  vec3 x2 = x0 - i2 + C.yyy;
  vec3 x3 = x0 - 0.5;
  i = mod289(i);
  vec4 p = permute(permute(permute(i.z + vec4(0.0, i1.z, i2.z, 1.0)) + i.y + vec4(0.0, i1.y, i2.y, 1.0))
    + i.x + vec4(0.0, i1.x, i2.x, 1.0));
  vec4 j = p - 49.0 * floor(p * (1.0 / 49.0));
  vec4 x_ = floor(j * (1.0 / 7.0));
  vec4 y_ = floor(j - 7.0 * x_);
  vec4 x = x_ * (2.0 / 7.0) + (0.5 / 7.0 - 1.0);
  vec4 y = y_ * (2.0 / 7.0) + (0.5 / 7.0 - 1.0);
  vec4 h = 1.0 - abs(x) - abs(y);
  vec4 b0 = vec4(x.xy, y.xy);
  vec4 b1 = vec4(x.zw, y.zw);
  vec4 s0 = floor(b0) * 2.0 + 1.0;
  vec4 s1 = floor(b1) * 2.0 + 1.0;
  vec4 sh = -step(h, vec4(0.0));
  vec4 a0 = b0.xzyw + s0.xzyw * sh.xxyy;
  vec4 a1 = b1.xzyw + s1.xzyw * sh.zzww;
  vec3 p0 = vec3(a0.xy, h.x);
  vec3 p1 = vec3(a0.zw, h.y);
  vec3 p2 = vec3(a1.xy, h.z);
  vec3 p3 = vec3(a1.zw, h.w);
  vec4 norm = inversesqrt(vec4(dot(p0, p0), dot(p1, p1), dot(p2, p2), dot(p3, p3)));
  p0 *= norm.x;
  p1 *= norm.y;
  p2 *= norm.z;
  p3 *= norm.w;
  vec4 m = max(0.5 - vec4(dot(x0, x0), dot(x1, x1), dot(x2, x2), dot(x3, x3)), 0.0);
  m = m * m;
  return 105.0 * dot(m * m, vec4(dot(p0, x0), dot(p1, x1), dot(p2, x2), dot(p3, x3)));
}

// ---- small helpers --------------------------------------------------------------------------
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
/** Saturated emission colour of a (pastel) host colour, max channel normalised to 1. */
vec3 vivid(vec3 c) {
  float l = luma(c);
  vec3 v = max(l + (c - l) * 1.3, vec3(0.0));
  return v / max(max(v.r, v.g), max(v.b, 1e-4));
}
mat2 rot2(float a) { float c = cos(a); float s = sin(a); return mat2(c, s, -s, c); } // CCW, y up
float sat(float x) { return clamp(x, 0.0, 1.0); }
float easeOutCubic(float x) { float k = 1.0 - sat(x); return 1.0 - k * k * k; }
/** Polynomial smooth minimum (k = blend radius, 0 = hard union). */
float smin(float a, float b, float k) {
  if (k <= 1e-4) return min(a, b);
  float h = max(k - abs(a - b), 0.0) / k;
  return min(a, b) - h * h * k * 0.25;
}
/** Shockwave radius at normalised age u in units of baseRadius (mirrors pack.js). */
float shockRadius(float u) { float k = 1.0 - sat(u); return 1.0 + SHOCK_REACH * (1.0 - k * k * k); }
`;

/** Accessors for the star data texture (layout documented in pack.js). */
export const STAR_FETCH = /* glsl */ `
uniform sampler2D uStars;
vec4 starTexel(int row, int k) { return texelFetch(uStars, ivec2(k, row), 0); }
`;

/** CSS px (y down) → clip space. */
export const VIEW = /* glsl */ `
uniform vec2 uView;      // canvas size in CSS px
uniform float uPxScale;  // render-target pixels per CSS px
uniform float uTime;     // seconds, wrapped on the CPU to keep float precision
vec4 cssToClip(vec2 css) { return vec4(css.x / uView.x * 2.0 - 1.0, 1.0 - css.y / uView.y * 2.0, 0.0, 1.0); }
vec2 quadCorner(int vid) { return vec2((vid & 1) == 0 ? -1.0 : 1.0, (vid & 2) == 0 ? -1.0 : 1.0); }
const vec4 CULLED = vec4(0.0, 0.0, 2.0, 1.0);
`;
