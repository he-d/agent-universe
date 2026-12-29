// Agent Universe – gamma-ray burst: the vertical ray, the anamorphic flare at its origin and the
// visible shockwave ring. One instanced quad per bursting star, spanning the full viewport height
// (the ray reaches the screen edges) and a generous width (flare and shockwave). Additive.

import { COMMON, STAR_FETCH, VIEW } from './common.js';

export const BEAM_VS = COMMON + STAR_FETCH + VIEW + /* glsl */ `
out vec2 vLocal;          // CSS px relative to the burst origin, y up
flat out vec4 vStar;      // baseRadius, burst envelope, phase, phase t
flat out vec4 vColor;     // host colour, variant
flat out float vTBurst;   // seconds since the burst phase started
void main() {
  int row = gl_InstanceID;
  vec4 t7 = starTexel(row, 7);
  float half_ = t7.x;
  if (half_ <= 0.0) { gl_Position = CULLED; return; }
  vec4 t0 = starTexel(row, 0);
  vec4 t4 = starTexel(row, 4);
  vec2 corner = quadCorner(gl_VertexID);
  vec2 css = vec2(t0.x + corner.x * half_, corner.y > 0.0 ? -2.0 : uView.y + 2.0);
  vLocal = vec2(css.x - t0.x, t0.y - css.y);
  vStar = vec4(t0.z, t4.z, t4.x, t4.y);
  vColor = vec4(starTexel(row, 1).rgb, starTexel(row, 5).x);
  vTBurst = starTexel(row, 6).x;
  gl_Position = cssToClip(css);
}
`;

export const BEAM_FS = COMMON + /* glsl */ `
uniform vec2 uView;
uniform float uTime;
uniform float uCssPerPx;
uniform float uMotion;
in vec2 vLocal;
flat in vec4 vStar;
flat in vec4 vColor;
flat in float vTBurst;
out vec4 fragColor;

const vec3 WHITE_HOT = vec3(1.0, 0.97, 0.93);

void main() {
  vec2 p = vLocal;
  float base = vStar.x;
  float env = vStar.y;                 // burst envelope from the world (sharp attack, smooth decay)
  int phase = int(vStar.z + 0.5);
  float nt = vStar.w;
  vec3 host = vColor.rgb;
  float tb = max(vTBurst, 0.0);
  float px = uCssPerPx;
  float ay = abs(p.y);
  vec3 c = vec3(0.0);

  // Dissipation during rebirth: the ray thins, breaks up into knots and fades.
  float diss = phase == 4 ? smoothstep(0.0, 0.6, nt) : 0.0;
  float flick = 1.0 + uMotion * (0.16 * sin(uTime * 83.0 + vColor.a * 30.0) * sin(uTime * 51.0)
                               + 0.1 * gnoise(vec2(uTime * 37.0, 1.7)));

  // ---- The ray: discharges up and down at high speed and reaches past the viewport edges.
  float reach = uView.y * 1.25 * (1.0 - exp(-tb * 16.0));
  float front = 1.0 - smoothstep(reach * 0.82, reach, ay);
  float along = front / (1.0 + pow(ay / (0.5 * uView.y), 1.4));
  // Relativistic knots stream outwards along a dead-straight lance.
  float flow = ay / (3.0 * base) - tb * 8.0;
  float knots = 0.5;
  float x = p.x;
  if (abs(p.x) < 7.0 * base) {   // the turbulence only matters close to the ray
    knots = sat(0.5 + 0.75 * gnoise(vec2(p.x / (1.2 * base), flow)) + 0.35 * gnoise(vec2(p.x / (0.5 * base), flow * 2.3 + 5.0)));
    x += gnoise(vec2(flow * 0.25, 3.1 + vColor.a * 7.0)) * 0.06 * base;
  }
  float wCore = base * (0.04 + 0.05 * env) * (1.0 - 0.7 * diss) + 0.6 * px;
  float wIn = base * (0.22 + 0.2 * env) * (1.0 - 0.45 * diss);
  float core = exp(-(x * x) / (wCore * wCore));
  float inner = exp(-(x * x) / (wIn * wIn));
  float haze = exp(-abs(x) / (base * 1.4));
  float breakup = mix(1.0, smoothstep(diss * 0.85, diss * 0.85 + 0.14, knots), sqrt(diss));
  float strength = env * along * breakup * flick;
  c += WHITE_HOT * core * (9.0 + 5.0 * knots) * strength;
  c += mix(host, WHITE_HOT, 0.2) * inner * (0.9 + 2.6 * knots) * strength;
  c += host * haze * 0.16 * strength;

  // ---- Anamorphic flare: a short, thin horizontal streak at the origin, tapering smoothly.
  float fh = 0.025 * base + 0.6 * px;
  float span = min(uView.x * 0.12, 20.0 * base);
  float taper = 1.0 - smoothstep(0.0, span, abs(p.x));
  float flare = exp(-(p.y * p.y) / (fh * fh)) * exp(-abs(p.x) / (span * 0.3)) * taper;
  flare += 0.25 * exp(-(p.y * p.y) / (9.0 * fh * fh)) * exp(-abs(p.x) / (span * 0.12));
  c += mix(host, vec3(0.72, 0.84, 1.0), 0.65) * flare * 4.0 * env * env;

  // ---- Shockwave ring: thin hot front, broadening and fading as it expands.
  if (vTBurst >= 0.0 && vTBurst < SHOCK_DURATION) {
    float u = vTBurst / SHOCK_DURATION;
    float r = length(p);
    float rs = shockRadius(u) * base;
    float w = base * (0.06 + 0.35 * u) + 0.7 * px;
    float d = (r - rs) / w;
    // Bright leading edge, softer body behind it, faint wake.
    float ring = exp(-d * d) * (d > 0.0 ? 1.0 : 0.6) + 0.5 * exp(-(d - 0.3) * (d - 0.3) * 9.0);
    float wake = (r < rs) ? exp(-(rs - r) / (0.8 * base + 4.0 * w)) * 0.1 : 0.0;
    float fade = pow(1.0 - u, 4.0);
    c += mix(host, WHITE_HOT, 0.35 * (1.0 - u)) * (ring * 0.6 + wake) * fade;
  }
  fragColor = vec4(c * HDR_OUT, 0.0);
}
`;
