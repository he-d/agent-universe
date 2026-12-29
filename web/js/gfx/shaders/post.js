// Agent Universe – post-processing.
//
// Bloom: physically based mip-chain bloom without threshold (Jimenez, "Next Generation Post
// Processing in Call of Duty: Advanced Warfare"): 13-tap downsamples (Karis-averaged on the first
// one to tame fireflies), 3×3 tent upsamples accumulated additively, energy-conserving mix.
// Composite: exposure + GRB flash, vignette, edge-only chromatic aberration, AgX tonemapping,
// triangular dither and a whisper of film grain against banding on the mostly black image.

import { COMMON } from './common.js';

export const DOWNSAMPLE_FS = COMMON + /* glsl */ `
uniform sampler2D uSrc;
uniform vec2 uSrcTexel;   // 1 / source size
uniform vec2 uDstSize;
uniform float uScale;     // HDR_OUT compensation on the first level, 1 afterwards
uniform int uKaris;
out vec4 fragColor;
vec3 tap(vec2 uv, float x, float y) { return texture(uSrc, uv + vec2(x, y) * uSrcTexel).rgb; }
float karis(vec3 c) { return 1.0 / (1.0 + luma(c)); }
void main() {
  vec2 uv = gl_FragCoord.xy / uDstSize;
  vec3 a = tap(uv, -2.0, 2.0), b = tap(uv, 0.0, 2.0), c = tap(uv, 2.0, 2.0);
  vec3 d = tap(uv, -2.0, 0.0), e = tap(uv, 0.0, 0.0), f = tap(uv, 2.0, 0.0);
  vec3 g = tap(uv, -2.0, -2.0), h = tap(uv, 0.0, -2.0), i = tap(uv, 2.0, -2.0);
  vec3 j = tap(uv, -1.0, 1.0), k = tap(uv, 1.0, 1.0), l = tap(uv, -1.0, -1.0), m = tap(uv, 1.0, -1.0);
  vec3 o;
  if (uKaris == 1) {
    vec3 g0 = (j + k + l + m) * 0.25;
    vec3 g1 = (a + b + d + e) * 0.25;
    vec3 g2 = (b + c + e + f) * 0.25;
    vec3 g3 = (d + e + g + h) * 0.25;
    vec3 g4 = (e + f + h + i) * 0.25;
    float w0 = 0.5 * karis(g0), w1 = 0.125 * karis(g1), w2 = 0.125 * karis(g2), w3 = 0.125 * karis(g3), w4 = 0.125 * karis(g4);
    o = (g0 * w0 + g1 * w1 + g2 * w2 + g3 * w3 + g4 * w4) / (w0 + w1 + w2 + w3 + w4);
  } else {
    o = e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
  }
  fragColor = vec4(max(o * uScale, 0.0), 1.0);
}
`;

export const UPSAMPLE_FS = COMMON + /* glsl */ `
uniform sampler2D uSrc;
uniform vec2 uSrcTexel;
uniform vec2 uDstSize;
uniform float uRadius;
out vec4 fragColor;
void main() {
  vec2 uv = gl_FragCoord.xy / uDstSize;
  vec2 o = uSrcTexel * uRadius;
  vec3 s = texture(uSrc, uv).rgb * 4.0;
  s += (texture(uSrc, uv + vec2(o.x, 0.0)).rgb + texture(uSrc, uv - vec2(o.x, 0.0)).rgb
      + texture(uSrc, uv + vec2(0.0, o.y)).rgb + texture(uSrc, uv - vec2(0.0, o.y)).rgb) * 2.0;
  s += texture(uSrc, uv + o).rgb + texture(uSrc, uv - o).rgb
     + texture(uSrc, uv + vec2(o.x, -o.y)).rgb + texture(uSrc, uv + vec2(-o.x, o.y)).rgb;
  fragColor = vec4(s * (1.0 / 16.0), 1.0);
}
`;

export const COMPOSITE_FS = COMMON + /* glsl */ `
uniform sampler2D uScene;
uniform sampler2D uBloom;
uniform vec2 uCanvas;         // canvas size in device px
uniform float uHdrInv;        // 1 / HDR_OUT of the scene targets
uniform float uBloomStrength;
uniform float uBloomNorm;     // 1 / number of accumulated bloom levels
uniform float uExposure;
uniform float uFlash;
uniform float uAberration;
uniform float uGrain;
uniform float uFrame;
out vec4 fragColor;

// AgX (Troy Sobotka), polynomial fit by Benjamin Wrensch (MIT).
vec3 agxContrast(vec3 x) {
  vec3 x2 = x * x;
  vec3 x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
vec3 agx(vec3 v) {
  const mat3 inset = mat3(0.842479062253094, 0.0423282422610123, 0.0423756549057051,
                          0.0784335999999992, 0.878468636469772, 0.0784336,
                          0.0792237451477643, 0.0791661274605434, 0.879142973793104);
  const mat3 outset = mat3(1.19687900512017, -0.0528968517574562, -0.0529716355144438,
                           -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
                           -0.0990297440797205, -0.0989611768448433, 1.15107367264116);
  const float minEv = -12.47393;
  const float maxEv = 4.026069;
  v = inset * max(v, vec3(1e-10));
  v = clamp(log2(v), minEv, maxEv);
  v = (v - minEv) / (maxEv - minEv);
  v = agxContrast(v);
  // Look: a little more punch and saturation than the neutral base.
  float l = luma(v);
  v = pow(max(v, 0.0), vec3(1.12));
  v = l + 1.12 * (v - l);
  return clamp(outset * v, 0.0, 1.0);
}

// Interleaved gradient noise (Jimenez 2014), animated per frame: cheap and well distributed.
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }

void main() {
  vec2 uv = gl_FragCoord.xy / uCanvas;
  vec2 d = uv - 0.5;
  float r2 = dot(d, d);
  // Chromatic aberration grows with the square of the distance: invisible in the centre.
  vec3 scene = texture(uScene, uv).rgb;
  if (r2 > 0.03) {
    vec2 ca = d * r2 * uAberration;
    scene.r = texture(uScene, uv - ca).r;
    scene.b = texture(uScene, uv + ca).b;
  }
  vec3 bloom = texture(uBloom, uv).rgb * uBloomNorm;
  float strength = uBloomStrength + 0.18 * uFlash;
  vec3 c = mix(scene * uHdrInv, bloom, strength);
  c *= uExposure * (1.0 + 1.2 * uFlash);
  c += bloom * uFlash * 0.4;
  float vig = 1.0 - 0.3 * pow(clamp(length(d * vec2(uCanvas.x / uCanvas.y, 1.0)) * 1.1, 0.0, 1.4), 2.6);
  c *= vig;
  c = agx(c);
  // Triangular-PDF dither (±1 LSB) plus faint luminance-weighted grain, both animated.
  float f = mod(uFrame, 64.0);
  vec2 n = vec2(ign(gl_FragCoord.xy + 5.588238 * f), ign(gl_FragCoord.xy + vec2(47.0, 17.0) + 5.588238 * f));
  float tpdf = (n.x + n.y - 1.0) / 255.0;
  float grain = (n.x - 0.5) * uGrain * (0.35 + 0.65 * (1.0 - luma(c)));
  c += tpdf + grain;
  fragColor = vec4(c, 1.0);
}
`;
