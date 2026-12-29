// Agent Universe – particles: ambient space dust and the infall streams of working black holes.
// Both are attribute-less instanced quads whose motion is a pure function of time, so nothing is
// simulated on the CPU.

import { COMMON, STAR_FETCH, VIEW } from './common.js';

/**
 * Ambient dust in four depth bands. Far dust is pin-sharp and faint, near dust is larger, softer
 * and drifts faster (bokeh-like). Dust near stars is lit in their colour; the eclipse void (lens
 * map alpha) silences it.
 */
export const DUST_VS = COMMON + STAR_FETCH + VIEW + /* glsl */ `
uniform sampler2D uLens;
uniform vec2 uCenter;
uniform float uBox;          // side of the wrap-around box (CSS px), centred on uCenter
uniform vec2 uBandCS[4];     // per depth band: rotation (cos, sin)
uniform vec2 uBandShift[4];  // per depth band: parallax shift (CSS px, y up)
uniform int uStarCount;
out vec2 vQuad;              // -1..1 across the particle
flat out vec3 vColor;
flat out float vSoft;        // 0 = pin-sharp gaussian, 1 = soft bokeh disc

void main() {
  int id = gl_InstanceID;
  int band = id & 3;
  uint h = pcg(uint(id) * 2654435761u + 977u);
  uint h1 = pcg(h);
  uint h2 = pcg(h1);
  uint h3 = pcg(h2);
  uint h4 = pcg(h3);
  uint h5 = pcg(h4);
  uint h6 = pcg(h5);
  float z = (float(band) + unorm(h3)) * 0.25;           // 0 far .. 1 near
  vec2 vel = (vec2(unorm(h1), unorm(h2)) - 0.5) * (0.0008 + 0.0035 * z);
  vec2 cell = fract(vec2(unorm(h4), unorm(h5)) + vel * uTime) - 0.5;
  vec2 l = cell * uBox;
  vec2 cs = uBandCS[band];
  vec2 o = vec2(cs.x * l.x - cs.y * l.y, cs.y * l.x + cs.x * l.y) + uBandShift[band];
  vec2 css = vec2(uCenter.x + o.x, uCenter.y - o.y);

  float sizeCss = mix(1.6 / uPxScale, 2.2 + 3.5 * unorm(h6), z * z);
  if (css.x < -sizeCss || css.y < -sizeCss || css.x > uView.x + sizeCss || css.y > uView.y + sizeCss) {
    gl_Position = CULLED;
    return;
  }
  // Light from nearby stars tints the dust in their host colour.
  vec3 light = vec3(0.0);
  for (int i = 0; i < 64; i++) {
    if (i >= uStarCount) break;
    vec4 t0 = starTexel(i, 0);
    vec4 t1 = starTexel(i, 1);
    vec2 dv = css - t0.xy;
    float reach = t0.z * 5.0;
    light += t1.rgb * t1.a * (reach * reach) / (dot(dv, dv) + reach * reach * 0.6) * (t0.w / max(t0.z, 1.0));
  }
  float voidA = sat(texture(uLens, vec2(css.x / uView.x, 1.0 - css.y / uView.y)).a);
  float tw = 0.75 + 0.25 * sin(uTime * (0.3 + unorm(h2)) + unorm(h3) * TAU);
  uint h7 = pcg(h6);
  vec3 tint = mix(vec3(0.75, 0.82, 1.0), vec3(1.0, 0.9, 0.8), unorm(h7));
  float lum = mix(0.10 + 0.25 * unorm(pcg(h7)), 0.022, z);
  vColor = (tint * lum + light * mix(0.06, 0.012, z)) * tw * (1.0 - voidA);
  vSoft = smoothstep(0.45, 0.85, z);
  vec2 corner = quadCorner(gl_VertexID);
  vQuad = corner;
  gl_Position = cssToClip(css + corner * sizeCss);
}
`;

export const DUST_FS = COMMON + /* glsl */ `
in vec2 vQuad;
flat in vec3 vColor;
flat in float vSoft;
out vec4 fragColor;
void main() {
  float r = length(vQuad);
  float sharp = exp(-r * r * 9.0);
  float disc = smoothstep(1.0, 0.55, r) * (0.55 + 0.45 * smoothstep(0.35, 0.9, r));
  float a = mix(sharp, disc * 0.35, vSoft);
  if (a < 0.002) discard;
  fragColor = vec4(vColor * a * HDR_OUT, 0.0);
}
`;

/**
 * Infall streams: per working star, particles spiral counter-clockwise from the surrounding space
 * into the accretion disk, flatten into the disk plane, heat up and vanish at the inner rim.
 */
export const INFALL_VS = COMMON + STAR_FETCH + VIEW + /* glsl */ `
uniform int uPerStar;
out vec2 vQuad;
flat out vec3 vColor;

// Position of particle k at normalised age u, in disk-aligned local coords (CSS px, y up).
vec2 infallPos(float u, float rStart, float rEnd, float th0, float spin, float cosI, float rDisk, float lift) {
  float r = rEnd + (rStart - rEnd) * pow(1.0 - u, 0.85);
  float th = th0 + 2.3 * (pow(rStart / r, 0.95) - 1.0) + spin * 0.125; // spin wraps at 64 turns → seamless
  vec2 q = vec2(cos(th), sin(th)) * r;
  float flatten = 1.0 - smoothstep(rDisk, rStart, r);
  q.y = q.y * mix(1.0, cosI, flatten) + lift * r * (1.0 - flatten);
  return q;
}

void main() {
  int id = gl_InstanceID;
  int row = id / uPerStar;
  int k = id - row * uPerStar;
  vec4 t2 = starTexel(row, 2);
  vec4 t0 = starTexel(row, 0);
  float working = t2.y;
  if (working < 0.01 || t0.w <= 0.0) { gl_Position = CULLED; return; }
  vec4 t1 = starTexel(row, 1);
  vec4 t3 = starTexel(row, 3);
  vec4 t7 = starTexel(row, 7);
  float base = t0.z;
  float R = t0.w;
  uint h = pcg(uint(k) * 7919u + uint(row) * 104729u + 13u);
  uint h1 = pcg(h);
  uint h2 = pcg(h1);
  uint h3 = pcg(h2);
  uint h4 = pcg(h3);
  float period = 2.4 + 3.2 * unorm(h);
  float u = fract(uTime / period + unorm(h1));
  float rEnd = HOLE_FRAC * R * 1.36;
  float rStart = base * (2.25 + 0.9 * unorm(h2)); // stays inside the ~2.9 × baseRadius keep-out
  float rDisk = DISK_OUTER * base;
  float cosI = max(1.0 - t3.z, 0.08);
  // Particles travel in three spiral lanes, so the infall reads as coherent streams.
  float lane = floor(unorm(h3) * 3.0);
  float th0 = lane * (TAU / 3.0) + (unorm(pcg(h4)) - 0.5) * 0.55 + float(row) * 1.7;
  float lift = (unorm(h4) - 0.5) * 0.7;
  float spin = t7.z;
  vec2 q = infallPos(u, rStart, rEnd, th0, spin, cosI, rDisk, lift);
  vec2 q2 = infallPos(min(u + 0.012, 1.0), rStart, rEnd, th0, spin, cosI, rDisk, lift);
  mat2 m = rot2(t3.w);
  vec2 p = m * q;
  vec2 v = m * (q2 - q);

  float r = length(q);
  float heat = smoothstep(rStart, rEnd * 1.05, r);           // 0 far .. 1 at the inner rim
  float fade = smoothstep(0.0, 0.18, u) * (1.0 - smoothstep(0.78, 0.97, u)); // dissolve into the disk
  vec3 dust = vec3(0.55, 0.6, 0.75);
  vec3 host = vivid(t1.rgb);
  vec3 c = mix(dust * 0.5, host, smoothstep(0.0, 0.6, heat));
  c = mix(c, mix(host, vec3(1.0, 0.95, 0.9), 0.35) * 1.2, smoothstep(0.8, 1.0, heat));
  float energy = (0.02 + 0.2 * heat * heat) * fade * smoothstep(0.01, 0.6, working) * t1.a;
  vColor = c * energy;

  // Thin streak along the motion; the gaussian reaches ~0 at the quad border.
  float px = 1.0 / uPxScale;
  float len = max(length(v) * 0.9, 1.0 * px);
  vec2 along = length(v) > 1e-4 ? normalize(v) : vec2(1.0, 0.0);
  vec2 side = vec2(-along.y, along.x);
  float wid = 0.45 * px;
  vec2 corner = quadCorner(gl_VertexID);
  vQuad = corner;
  vec2 local = p + along * corner.x * (len + 2.0 * wid) + side * corner.y * wid * 2.6;
  gl_Position = cssToClip(t0.xy + vec2(local.x, -local.y));
}
`;

export const INFALL_FS = COMMON + /* glsl */ `
in vec2 vQuad;
flat in vec3 vColor;
out vec4 fragColor;
void main() {
  float a = exp(-vQuad.y * vQuad.y * 3.4) * (1.0 - smoothstep(0.35, 1.0, abs(vQuad.x)));
  fragColor = vec4(vColor * a * HDR_OUT, 0.0);
}
`;
