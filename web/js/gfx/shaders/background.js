// Agent Universe – background: nebula field and the full-resolution background composite.
//
// The nebula is expensive (domain-warped fbm) but changes slowly, so it is rendered at reduced
// resolution in horizontal bands spread over several frames into a back buffer and swapped when
// complete. Every nebula texture remembers the layer transform (rotation, parallax, zoom) it was
// rendered with; the composite maps the current transform onto it, so universal rotation and
// pointer parallax stay perfectly smooth no matter how old the texture is.
//
// The nebula texture's alpha carries the star-density field (clustering + galactic band), which
// is far too low-frequency to evaluate per pixel; the dense star layers read it for free.
//
// The composite evaluates the procedural starfield per pixel at the *lensed* source position
// (lens map from lens.js), so working stars bend the stars and the nebula behind them for free,
// and applies the eclipse void and Einstein-ring brightening.

import { COMMON } from './common.js';

export const FULLSCREEN_VS = /* glsl */ `
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

/** Shared nebula-space helpers: layer transform and texture mapping. */
const NEBULA_SPACE = /* glsl */ `
uniform vec2 uView;     // CSS px
uniform vec2 uCenter;   // universal centre, CSS px (y down)
uniform float uMargin;  // nebula texture margin as a fraction of the viewport per side

uniform float uBandWidth; // galactic band half-width (CSS px)

// A Milky-Way-like band across the sky (layer space): 1 on its spine, 0 far away.
float galacticBand(vec2 n) {
  vec2 normal = vec2(-0.42, 0.91);
  float d = dot(n, normal) + (vnoise(n / 1100.0 + 3.7) - 0.5) * uBandWidth * 1.4;
  return exp(-(d * d) / (uBandWidth * uBandWidth));
}

// CSS position (y down) → offset from the centre, y up.
vec2 centred(vec2 css) { return vec2(css.x - uCenter.x, uCenter.y - css.y); }
// Layer transform: content at layer position L appears on screen at R(angle) * L * zoom + shift.
vec2 toLayer(vec2 o, vec2 cs, vec2 shift, float zoom) {
  vec2 v = o - shift;
  return vec2(cs.x * v.x + cs.y * v.y, -cs.y * v.x + cs.x * v.y) / zoom;
}
vec2 fromLayer(vec2 l, vec2 cs, vec2 shift, float zoom) {
  vec2 v = l * zoom;
  return vec2(cs.x * v.x - cs.y * v.y, cs.y * v.x + cs.x * v.y) + shift;
}
`;

export const NEBULA_FS = COMMON + NEBULA_SPACE + /* glsl */ `
uniform vec2 uSize;        // nebula target size (px)
uniform vec2 uLayerCS;     // cos/sin of the nebula layer angle at render time
uniform vec2 uLayerShift;  // parallax shift (CSS px, y up)
uniform float uLayerZoom;
uniform vec2 uLoop;        // slow evolution: point on a large circle in noise space
uniform int uOctaves;
uniform vec3 uHost[8];
uniform int uHostCount;
out vec4 fragColor;

// Palette (linear light): deep indigo, teal and magenta, low key.
const vec3 INDIGO = vec3(0.014, 0.016, 0.062);
const vec3 TEAL = vec3(0.003, 0.056, 0.058);
const vec3 MAGENTA = vec3(0.075, 0.006, 0.042);
const vec3 EMBER = vec3(0.065, 0.024, 0.012);

vec3 nebula(vec2 n, out float band) {
  vec2 p = n / 820.0 + vec2(3.1, 1.7);
  vec2 ev = uLoop;
  vec2 q = vec2(fbm(p + ev, 3), fbm(p + vec2(5.2, 1.3) - ev.yx, 3));
  vec2 r = vec2(fbm(p + 3.2 * q + vec2(1.7, 9.2) + 0.6 * ev, 3), fbm(p + 3.2 * q + vec2(8.3, 2.8) - 0.5 * ev.yx, 3));
  float body = fbm(p + 2.4 * r, uOctaves);
  // Where clouds exist at all: a very large-scale mask keeps big parts of the sky black.
  float region = smoothstep(-0.2, 0.4, fbm(n / 2600.0 + vec2(-4.0, 2.0) + 0.15 * ev, 3));
  float dens = pow(smoothstep(-0.1, 0.6, body), 1.6) * region;
  // Thin dark dust lanes (ridged noise) cut through the bright parts.
  float ridge = 1.0 - abs(fbm(p * 2.2 + 1.3 * r + vec2(2.0, -3.0), 4) * 2.0);
  float lanes = smoothstep(0.72, 0.97, ridge);
  // Colour regions: indigo base with teal and magenta veils, a rare warm ember.
  float wTeal = smoothstep(-0.05, 0.35, fbm(n / 1500.0 + vec2(9.1, 4.4) + 0.4 * q, 3));
  float wMag = smoothstep(-0.02, 0.32, fbm(n / 1300.0 + vec2(-6.3, 1.9) + 0.5 * r, 3));
  vec3 col = mix(INDIGO, TEAL, wTeal);
  col = mix(col, MAGENTA, wMag * (1.0 - 0.5 * wTeal));
  col = mix(col, EMBER, smoothstep(0.5, 0.9, body + 0.3 * q.y) * 0.35);
  // Faint host tint: each active host owns a soft region of the sky.
  if (uHostCount > 0) {
    vec3 tint = vec3(0.0);
    float wsum = 0.0;
    for (int i = 0; i < 8; i++) {
      if (i >= uHostCount) break;
      float w = 0.5 + 0.5 * gnoise(n / 1700.0 + vec2(float(i) * 7.31, float(i) * 3.17));
      w = w * w * w;
      tint += uHost[i] * w;
      wsum += w;
    }
    tint /= max(wsum, 1e-4);
    col = mix(col, tint * (luma(col) / max(luma(tint), 1e-4)), 0.22);
  }
  vec3 emission = col * (dens * 2.4 + dens * dens * 1.5);
  emission *= 1.0 - 0.8 * lanes * smoothstep(0.1, 0.5, dens);
  // Unresolved starlight along the galactic band, split by a dark rift.
  band = galacticBand(n);
  float rift = smoothstep(0.55, 1.0, band) * smoothstep(-0.1, 0.35, fbm(p * 1.6 + vec2(4.0, 1.0), 4));
  emission += vec3(0.016, 0.015, 0.021) * band * (0.55 + 0.45 * (0.5 + body)) * (1.0 - 0.75 * rift);
  emission *= 1.0 - 0.5 * rift;
  return emission;
}

void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
  vec2 s = uv * (1.0 + 2.0 * uMargin) - uMargin; // 0..1 across the viewport (y up)
  vec2 css = vec2(s.x * uView.x, (1.0 - s.y) * uView.y);
  vec2 n = toLayer(centred(css), uLayerCS, uLayerShift, uLayerZoom);
  float band;
  vec3 neb = nebula(n, band);
  // Star density for the dense layers: clusters and voids, concentrated along the band.
  float cluster = 0.06 + 1.7 * pow(sat(vnoise(n / 900.0 + 7.3) * 1.9 - 0.45), 1.5);
  float density = cluster * (0.45 + 1.6 * band);
#if LENS_ENCODED
  neb = sqrt(neb);   // 8-bit fallback: perceptual encoding against banding
#endif
  fragColor = vec4(neb, density * 0.25);
}
`;

export const BACKGROUND_FS = COMMON + NEBULA_SPACE + /* glsl */ `
uniform sampler2D uLens;
uniform sampler2D uNebula;
uniform vec2 uRtSize;          // scene target size (px)
uniform float uPxScale;        // render px per CSS px
uniform float uTime;
uniform float uTwinkle;        // 1 normal, reduced with prefers-reduced-motion
// Current nebula layer transform and the one the nebula texture was rendered with.
uniform vec2 uNebCS;
uniform vec2 uNebShift;
uniform float uNebZoom;
uniform vec2 uNebThenCS;
uniform vec2 uNebThenShift;
uniform float uNebThenZoom;
// Star layers, far → near.
uniform vec2 uLayerCS[5];
uniform vec2 uLayerShift[5];
uniform float uLayerZoom[5];
out vec4 fragColor;

// Star colour temperature: 0 = hot blue-white, 0.5 = white, 1 = warm orange.
vec3 starTint(float t) {
  vec3 hot = vec3(0.66, 0.78, 1.0);
  vec3 white = vec3(1.0, 0.96, 0.92);
  vec3 warm = vec3(1.0, 0.74, 0.48);
  return t < 0.5 ? mix(hot, white, t * 2.0) : mix(white, warm, (t - 0.5) * 2.0);
}

/**
 * One layer of procedural point stars: at most one star per cell, placed with a margin so its
 * profile never leaves the cell (only the pixel's own cell is evaluated).
 * q: layer-space position (CSS px), fp: source-space pixel footprint in render px.
 */
vec3 starLayer(vec2 q, float cell, float prob, float sigma, float gain, float seed, float fp, float spikes, float clustering) {
  vec2 ci = floor(q / cell);
  // Four independent random lanes (presence, jitter, magnitude); a single multi-output hash
  // would correlate presence with magnitude.
  vec4 h = vec4(hash12(ci + seed), hash22(ci * 1.37 + seed * 0.71 + 19.1), hash12(ci.yx * 0.93 - seed + 47.3));
  // Soft presence threshold: as the layers turn slowly against the density field, stars near
  // the threshold fade in and out over minutes instead of popping.
  float density = min(prob * clustering, 0.62);
  float presence = sat((density - h.x) * 25.0);
  if (presence <= 0.0) return vec3(0.0);
  vec2 jitter = h.yz;
  float m = h.w;
  float temp = fract(h.w * 61.7 + h.y * 13.1);
  // Faint layers use full jitter (a clipped sub-pixel star is invisible, a lattice is not);
  // bright layers keep a margin so their profile never leaves the cell.
  float marginCss = gain < 0.15 ? 0.0 : (spikes > 0.0 ? 46.0 : 2.2 * sigma + 0.5) / uPxScale;
  float inner = max(0.0, 1.0 - 2.0 * marginCss / cell);
  vec2 sp = (ci + 0.5 + (jitter - 0.5) * inner) * cell;
  vec2 d = (q - sp) * uPxScale; // render px
  float mag = m * m * m * m;    // many faint, few bright
  temp = temp * temp * 0.85 + 0.12 * step(0.86, temp); // mostly white/blue-white, some warm
  // Footprint-aware width: demagnified (lensed) stars widen instead of aliasing, flux conserved.
  float s2 = sigma * sigma;
  float e2 = s2 + 0.2 * fp * fp;
  float amp = gain * (0.12 + 2.6 * mag) * (s2 / e2);
  float r2 = dot(d, d);
  float profile = exp(-r2 / (2.0 * e2));
  float twk = 1.0;
  if (gain > 0.15) {
    // Visible stars twinkle gently and get a faint wide skirt (point-spread function).
    twk += uTwinkle * (0.12 + 0.3 * mag) * sin(uTime * (0.7 + 2.6 * fract(m * 37.0)) + temp * 40.0);
    profile += 0.03 * mag * exp(-sqrt(r2) / (3.0 * sigma + 1.0));
  }
  if (spikes > 0.0) {
    vec2 a = rot2(0.785 + 0.11) * d;
    float len = 3.0 + 8.0 * mag;
    float sp1 = exp(-abs(a.y) / 0.45) * exp(-abs(a.x) / len);
    float sp2 = exp(-abs(a.x) / 0.45) * exp(-abs(a.y) / len);
    profile += spikes * (0.015 + 0.06 * mag) * (sp1 + sp2);
  }
  return starTint(temp) * (amp * twk * profile * presence);
}

void main() {
  vec2 fc = gl_FragCoord.xy;
  vec2 css = vec2(fc.x, uRtSize.y - fc.y) / uPxScale;
  vec4 lens = texture(uLens, fc / uRtSize);
#if LENS_ENCODED
  lens.rg = (lens.rg - 0.5) * LENS_RANGE;
#endif
  vec2 src = css + lens.rg;              // lensed source position (CSS px, y down)
  vec2 o = centred(src);
  float fp = length(fwidth(src)) * uPxScale * 0.7071;

  // Nebula: current layer coordinates mapped into the (possibly older) nebula texture.
  vec2 nl = toLayer(o, uNebCS, uNebShift, uNebZoom);
  vec2 then = fromLayer(nl, uNebThenCS, uNebThenShift, uNebThenZoom);
  vec2 nuv = vec2((then.x + uCenter.x) / uView.x, (then.y + (uView.y - uCenter.y)) / uView.y);
  nuv = (nuv + uMargin) / (1.0 + 2.0 * uMargin);
  vec4 neb = texture(uNebula, nuv);
#if LENS_ENCODED
  neb.rgb *= neb.rgb;
#endif
  vec3 col = neb.rgb;
  float dens = neb.a * 4.0;

  // Starfield: five depth layers, each rotating and parallaxing by its own fraction.
  col += starLayer(toLayer(o, uLayerCS[0], uLayerShift[0], uLayerZoom[0]), 9.0, 0.34, 0.55, 0.035, 113.0, fp, 0.0, dens);
  col += starLayer(toLayer(o, uLayerCS[1], uLayerShift[1], uLayerZoom[1]), 20.0, 0.42, 0.60, 0.085, 271.0, fp, 0.0, mix(1.0, dens, 0.8));
  col += starLayer(toLayer(o, uLayerCS[2], uLayerShift[2], uLayerZoom[2]), 44.0, 0.55, 0.66, 0.26, 419.0, fp, 0.0, mix(1.0, dens, 0.3));
  col += starLayer(toLayer(o, uLayerCS[3], uLayerShift[3], uLayerZoom[3]), 100.0, 0.6, 0.78, 0.6, 587.0, fp, 0.0, 1.0);
  col += starLayer(toLayer(o, uLayerCS[4], uLayerShift[4], uLayerZoom[4]), 320.0, 0.40, 0.92, 1.8, 733.0, fp, 1.0, 1.0);

  // Lens extras: Einstein-ring brightening (b) and eclipse void (a).
  col *= 1.0 + lens.b;
  col *= 1.0 - sat(lens.a);
  fragColor = vec4(col * HDR_OUT, 1.0);
}
`;
