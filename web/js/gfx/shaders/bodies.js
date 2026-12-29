// Agent Universe – sub-agent bodies: lit planets, comet-like trails and orbit guide lines.
// All three are attribute-less instanced draws reading the planet / orbit data textures.
// Planets and trails are drawn in two groups (behind the stars, in front of the stars) selected
// by uFirst; orbits are drawn twice with uSide = -1 (far half, behind the stars) and +1.

import { COMMON, VIEW } from './common.js';

const PLANET_FETCH = /* glsl */ `
uniform sampler2D uPlanets;
uniform int uFirst;   // first planet row of the drawn group
vec4 planetTexel(int row, int k) { return texelFetch(uPlanets, ivec2(k, row), 0); }
vec2 trailPoint(int row, int k) {
  vec4 t = planetTexel(row, 5 + (k >> 1));
  return (k & 1) == 0 ? t.xy : t.zw;
}
`;

export const PLANET_VS = COMMON + VIEW + PLANET_FETCH + /* glsl */ `
out vec2 vUv;               // planet radii
flat out vec4 vColor;       // surface colour, alpha
flat out vec4 vLight;       // direction towards the star (view space), intensity
flat out vec4 vLightColor;  // light colour, variant
flat out float vRadius;     // CSS px
void main() {
  int row = uFirst + gl_InstanceID;
  vec4 t0 = planetTexel(row, 0);
  vec4 t1 = planetTexel(row, 1);
  if (t0.z <= 0.0 || t1.a <= 0.0) { gl_Position = CULLED; return; }
  float halo = 1.5 + 2.0 / max(t0.z, 1.0);
  vec2 corner = quadCorner(gl_VertexID);
  vUv = corner * halo;
  vColor = t1;
  vLight = planetTexel(row, 2);
  vLightColor = planetTexel(row, 3);
  vRadius = t0.z;
  gl_Position = cssToClip(t0.xy + vec2(corner.x, -corner.y) * halo * t0.z);
}
`;

export const PLANET_FS = COMMON + /* glsl */ `
uniform float uTime;
uniform float uCssPerPx;
in vec2 vUv;
flat in vec4 vColor;
flat in vec4 vLight;
flat in vec4 vLightColor;
flat in float vRadius;
out vec4 fragColor;
void main() {
  vec2 p = vUv;
  float r = length(p);
  float aa = uCssPerPx / vRadius;               // one pixel in planet radii
  float cov = clamp((1.0 - r) / aa + 0.5, 0.0, 1.0);
  vec3 L = vLight.xyz;
  float intensity = vLight.w;
  float variant = vLightColor.w;
  vec3 base = vColor.rgb;
  vec3 lightCol = vLightColor.rgb * intensity;
  vec3 atmoCol = mix(base, vLightColor.rgb, 0.55) * 1.2;

  vec3 c = vec3(0.0);
  if (cov > 0.0) {
    vec3 n = vec3(p, sqrt(max(1.0 - r * r, 0.0)));
    // Banded surface on a tilted, slowly rotating sphere.
    vec3 axis = normalize(vec3(sin(variant * 7.0) * 0.45, 1.0, cos(variant * 5.0) * 0.3));
    float lat = dot(n, axis);
    vec3 east = normalize(cross(axis, vec3(0.0, 0.0, 1.0)) + 1e-4);
    float lon = atan(dot(n, east), n.z) + uTime * (0.12 + 0.25 * variant);
    float turb = gnoise(vec2(lon * 1.5, lat * 5.0 + variant * 20.0));
    float bands = 0.5 + 0.5 * sin(lat * (6.0 + 9.0 * variant) + 1.8 * turb + variant * 12.0);
    vec3 albedo = base * (0.72 + 0.42 * bands);
    float ndl = dot(n, L);
    float terminator = smoothstep(-0.1, 0.3, ndl);
    float diffuse = max(ndl, 0.0) * 0.85 + terminator * 0.15;
    c = albedo * lightCol * diffuse * 1.55;
    c += albedo * 0.012;                                   // dark night side
    float fres = pow(1.0 - n.z, 2.5);
    c += atmoCol * fres * smoothstep(-0.35, 0.35, ndl) * intensity * 0.9;
    c *= cov;
  }
  // Thin atmosphere beyond the limb; forward scattering makes backlit planets glow as a ring.
  float outside = max(r - 1.0, 0.0);
  vec2 lp = L.xy;
  float facing = dot(r > 1e-4 ? p / r : vec2(0.0), length(lp) > 1e-4 ? normalize(lp) : vec2(0.0));
  float back = max(-L.z, 0.0);
  float halo = exp(-outside * (10.0 + 6.0 * vRadius / 8.0)) * (1.0 - cov)
             * (smoothstep(-0.3, 0.9, facing) * (0.25 + 1.8 * back * back) + 0.04);
  c += atmoCol * halo * intensity * 0.8;
  float a = vColor.a;
  fragColor = vec4(c * a * HDR_OUT, cov * a);
}
`;

/** Trails: one triangle strip per planet (2 vertices per trail point), tapering and fading. */
export const TRAIL_VS = COMMON + VIEW + PLANET_FETCH + /* glsl */ `
out float vSide;
out float vAge;
flat out vec3 vColor;
void main() {
  int row = uFirst + gl_InstanceID;
  vec4 t4 = planetTexel(row, 4);
  int count = int(t4.x + 0.5);
  vec4 t0 = planetTexel(row, 0);
  vec4 t1 = planetTexel(row, 1);
  if (count < 2 || t1.a <= 0.0) { gl_Position = CULLED; return; }
  int k = gl_VertexID >> 1;
  float side = (gl_VertexID & 1) == 0 ? -1.0 : 1.0;
  bool past = k >= count;
  k = min(k, count - 1);
  vec2 pk = trailPoint(row, k);
  vec2 pa = trailPoint(row, max(k - 1, 0));
  vec2 pb = trailPoint(row, min(k + 1, count - 1));
  vec2 tang = pb - pa;
  tang = dot(tang, tang) > 1e-8 ? normalize(tang) : vec2(1.0, 0.0);
  vec2 nrm = vec2(-tang.y, tang.x);
  float u = float(k) / float(count - 1);
  float w = t0.z * 0.8 * pow(1.0 - u, 0.6);
  float px = 1.0 / uPxScale;
  float wDraw = max(w, 1.0 * px) + px;
  if (past) wDraw = 0.0;
  vSide = side * wDraw / max(w, 0.5 * px);
  vAge = u;
  vec4 t2 = planetTexel(row, 2);
  vec4 t3 = planetTexel(row, 3);
  float thin = min(1.0, w / px);                 // sub-pixel trails fade instead of aliasing
  vColor = mix(t1.rgb, t3.rgb, 0.5) * (0.25 + 0.75 * min(t2.w, 1.5)) * t1.a * thin * 0.55;
  gl_Position = cssToClip(pk + nrm * side * wDraw);
}
`;

export const TRAIL_FS = COMMON + /* glsl */ `
in float vSide;
in float vAge;
flat in vec3 vColor;
out vec4 fragColor;
void main() {
  float cross_ = exp(-vSide * vSide * 2.2);
  float fade = pow(1.0 - vAge, 1.7);
  fragColor = vec4(vColor * cross_ * fade * HDR_OUT, 0.0);
}
`;

/** Orbit guide lines: closed strips with mitred joins, about one device pixel wide. */
export const ORBIT_VS = COMMON + VIEW + /* glsl */ `
uniform sampler2D uOrbits;
uniform float uSide;   // -1: far half (drawn behind the stars), +1: near half
out float vAcross;     // distance from the centre line in render px
out float vWeight;
flat out vec4 vColor;
vec4 orbitTexel(int row, int k) { return texelFetch(uOrbits, ivec2(k, row), 0); }
void main() {
  int row = gl_InstanceID;
  vec4 head = orbitTexel(row, 0);
  int count = int(orbitTexel(row, 1).x + 0.5);
  if (count < 3 || head.a <= 0.0) { gl_Position = CULLED; return; }
  int k = gl_VertexID >> 1;
  float side = (gl_VertexID & 1) == 0 ? -1.0 : 1.0;
  if (k > count) k = count;                // surplus vertices collapse onto the closing point
  int i0 = k % count;
  vec4 pk = orbitTexel(row, 2 + i0);
  vec4 pa = orbitTexel(row, 2 + (i0 + count - 1) % count);
  vec4 pb = orbitTexel(row, 2 + (i0 + 1) % count);
  vec2 tang = pb.xy - pa.xy;
  tang = dot(tang, tang) > 1e-8 ? normalize(tang) : vec2(1.0, 0.0);
  vec2 nrm = vec2(-tang.y, tang.x);
  float halfPx = 1.6;
  vAcross = side * halfPx;
  // Complementary weights: both passes together draw every segment exactly once.
  vWeight = uSide > 0.0 ? 0.5 + 0.5 * pk.z : 0.5 - 0.5 * pk.z;
  vColor = vec4(head.rgb * head.a * (uSide > 0.0 ? 0.55 : 0.22), 1.0);
  gl_Position = cssToClip(pk.xy + nrm * side * halfPx / uPxScale);
}
`;

export const ORBIT_FS = COMMON + /* glsl */ `
in float vAcross;
in float vWeight;
flat in vec4 vColor;
out vec4 fragColor;
void main() {
  float cov = clamp(1.15 - abs(vAcross), 0.0, 1.0);
  fragColor = vec4(vColor.rgb * cov * sat(vWeight) * HDR_OUT, 0.0);
}
`;
