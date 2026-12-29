// Agent Universe – lens / void map.
//
// One instanced quad per star that bends space (working black holes, the collapsed nova remnant,
// GRB shockwaves) or silences it (eclipse void). Rendered at half resolution with additive
// blending into an RGBA16F target:
//   rg = source offset in CSS px (y down): the background is sampled at pixel + rg,
//   b  = Einstein-ring / shock-front brightening,   a = void darkness.
// Without float targets the map falls back to RGBA8 with a biased encoding and no blending.

import { COMMON, STAR_FETCH, VIEW } from './common.js';

export const LENS_VS = COMMON + STAR_FETCH + VIEW + /* glsl */ `
out vec2 vLocal;
flat out vec4 vStar;   // baseRadius, radius, working, extent
flat out vec4 vNova;   // phase, t, void, seconds since burst start
void main() {
  int row = gl_InstanceID;
  vec4 t0 = starTexel(row, 0);
  vec4 t6 = starTexel(row, 6);
  float ext = t6.w;
  if (ext <= 0.0) { gl_Position = CULLED; return; }
  vec4 t2 = starTexel(row, 2);
  vec4 t4 = starTexel(row, 4);
  vLocal = quadCorner(gl_VertexID) * ext;
  vStar = vec4(t0.z, t0.w, t2.y, ext);
  vNova = vec4(t4.x, t4.y, t4.w, t6.x);
  gl_Position = cssToClip(t0.xy + vec2(vLocal.x, -vLocal.y));
}
`;

export const LENS_FS = COMMON + /* glsl */ `
in vec2 vLocal;
flat in vec4 vStar;
flat in vec4 vNova;
out vec4 fragColor;
void main() {
  vec2 p = vLocal;                 // CSS px, y up
  float r = max(length(p), 1e-3);
  vec2 dir = p / r;
  float base = vStar.x;
  float R = vStar.y;
  float working = vStar.z;
  int phase = int(vNova.x + 0.5);
  float t = vNova.y;
  float win = 1.0 - smoothstep(0.5, 1.0, r / vStar.w);

  // Point lens (Einstein radius thetaE): the source is sampled closer to the centre, which
  // magnifies the sky into a ring around the hole; inside the ring the image flips.
  float Rh = HOLE_FRAC * max(R, 0.6 * base);
  float thetaE = working * 1.5 * Rh;
  if (phase == 1) thetaE = max(thetaE, base * 0.85 * t * t);
  else if (phase == 2) thetaE = max(thetaE, base * 0.85);
  else if (phase == 3) thetaE = max(thetaE, base * 0.85 * (1.0 - t) * (1.0 - t));
  float e2 = thetaE * thetaE;
  vec2 src = p - dir * (e2 / max(r, 0.3 * thetaE + 0.5)) * win;
  // Frame dragging: the source is turned clockwise, so the image swirls counter-clockwise.
  float swirl = 1.15 * working * pow(Rh / max(r, Rh), 2.0) * win;
  src = rot2(-swirl) * src;
  float ring = (r - thetaE) / (0.2 * thetaE + 1.0);
  float gain = (0.6 * working + 0.4 * step(0.5, float(phase)) * step(float(phase), 3.5)) * exp(-ring * ring) * step(1e-3, thetaE);

  // GRB shockwave: a refracting ripple travelling outwards, with a bright front.
  if (vNova.w >= 0.0 && vNova.w < SHOCK_DURATION) {
    float u = vNova.w / SHOCK_DURATION;
    float x = r - shockRadius(u) * base;
    float w = base * (0.3 + 1.5 * u);
    float g = exp(-(x * x) / (w * w));
    float fade = (1.0 - u) * sqrt(1.0 - u);
    src += dir * base * 0.9 * fade * (x / w) * g;
    gain += 0.9 * (1.0 - u) * (1.0 - u) * g;
  }

  // Eclipse silence: the node's space goes dark.
  float voidA = vNova.z * (1.0 - smoothstep(0.2, 1.0, r / (VOID_REACH * base)));
  vec2 disp = src - p;
  disp.y = -disp.y; // to CSS y-down
#if LENS_ENCODED
  if (dot(disp, disp) < 0.01 && gain < 0.004 && voidA < 0.004) discard;
  fragColor = vec4(clamp(disp / LENS_RANGE + 0.5, 0.0, 1.0), sat(gain), sat(voidA));
#else
  fragColor = vec4(disp, gain, voidA);
#endif
}
`;
