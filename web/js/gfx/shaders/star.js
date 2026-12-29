// Agent Universe – star pass: one instanced quad per session star.
//
// A single shader morphs continuously between the looks, driven by the state weights:
//   idle     – sharp limb, hot white centre into the host colour, limb darkening, granulation,
//              multi-scale corona with faint streamers, very subtle diffraction spikes;
//   working  – the core collapses from the centre into an event-horizon shadow, the corona
//              flattens into a turbulent accretion disk (differential CCW rotation, Doppler
//              beaming), whose far half is lensed up over the shadow, plus a thin photon ring;
//   waiting  – expanded host-coloured star with erratic pulsing, prominences and attention rings;
//   nova     – implosion ring, eclipse pin-prick, burst origin flash and rebirth ignition glow
//              (the vertical ray itself is drawn by beam.js);
//   blobs    – liquid smooth-union metaballs bridging out of the core / photon ring.
// Output is premultiplied: opaque bodies (core, shadow, liquid) occlude what was drawn before
// (back planets, far orbit halves), glows are purely additive.

import { COMMON, STAR_FETCH, VIEW } from './common.js';

export const STAR_VS = COMMON + STAR_FETCH + VIEW + /* glsl */ `
out vec2 vLocal;          // CSS px relative to the centre, y up
flat out vec4 vGeo;       // baseRadius, radius, extent, highlight
flat out vec4 vColor;     // host colour, emission
flat out vec4 vState;     // idle, working, waiting, pulse
flat out vec4 vDisk;      // spin layer A, spin layer B, diskTilt, diskAngle
flat out vec4 vNova;      // phase, t, burst, void
flat out vec4 vMisc;      // variant, brightness, depth, blob count
flat out vec4 vCentre;    // centre x, y (CSS), seconds since burst start, unused
flat out int vRow;
void main() {
  int row = gl_InstanceID;
  vec4 t0 = starTexel(row, 0);
  vec4 t6 = starTexel(row, 6);
  float ext = t6.z;
  if (ext <= 0.0) { gl_Position = CULLED; return; }
  vLocal = quadCorner(gl_VertexID) * ext;
  vGeo = vec4(t0.z, t0.w, ext, t6.y);
  vColor = starTexel(row, 1);
  vState = starTexel(row, 2);
  vDisk = starTexel(row, 3);
  vNova = starTexel(row, 4);
  vMisc = starTexel(row, 5);
  vCentre = vec4(t0.xy, t6.x, 0.0);
  vRow = row;
  gl_Position = cssToClip(t0.xy + vec2(vLocal.x, -vLocal.y));
}
`;

export const STAR_FS = COMMON + STAR_FETCH + /* glsl */ `
uniform float uTime;
uniform float uCssPerPx;   // CSS px per render pixel (anti-aliasing width)
uniform float uMotion;     // 1 = full motion, lower with prefers-reduced-motion
in vec2 vLocal;
flat in vec4 vGeo;
flat in vec4 vColor;
flat in vec4 vState;
flat in vec4 vDisk;
flat in vec4 vNova;
flat in vec4 vMisc;
flat in vec4 vCentre;
flat in int vRow;
out vec4 fragColor;

const vec3 WHITE_HOT = vec3(1.0, 0.96, 0.9);
const float PHOTON = 1.06;   // photon ring / shadow radius
const float DISK_IN = 1.36;  // disk inner edge / shadow radius

// Irregular high-frequency flicker 0..1 (incommensurate sines + noise).
float erratic(float t, float v) {
  float a = sin(t * 11.3 + v * 40.0) * sin(t * 7.1 + v * 13.0);
  float b = sin(t * 23.7 + v * 7.0);
  float n = gnoise(vec2(t * 5.0, v * 31.0));
  return sat(0.5 + 0.3 * a + 0.12 * b + 0.45 * n);
}

// Turbulent streaky disk texture in (angle, log radius); periodic in angle.
float diskTex(float phi, float lr, float seed) {
  vec3 q = vec3(cos(phi) * 1.6, sin(phi) * 1.6, lr * 5.0 + seed);
  float a = snoise(q);
  float b = snoise(q * vec3(2.2, 2.2, 3.1) + 3.1);
  float filaments = pow(1.0 - abs(a), 2.5);
  return 0.65 * filaments + 0.35 * (0.5 + 0.5 * b) - 0.3;
}

// Accretion-disk emission at disk-plane polar coordinates: rgb = light, a = optical density.
vec4 diskSample(float rho, float phi, float Rin, float Rout, float sinI, vec3 host) {
  float x = rho / Rin;
  float prof = smoothstep(0.97, 1.1, x) * (1.0 - smoothstep(0.5, 1.0, rho / Rout));
  if (prof <= 0.0) return vec4(0.0);
  // Differential rotation (inner parts faster), two layers cross-faded to bound the shear.
  float om = pow(x, -1.5);
  float wA = 1.0 - abs(2.0 * vDisk.x / SPIN_PERIOD - 1.0);
  float lr = log(x);
  float tex = mix(diskTex(phi - vDisk.y * om, lr, 3.7), diskTex(phi - vDisk.x * om, lr, 0.0), wA);
  float dens = clamp(0.7 + 0.9 * tex, 0.1, 1.4);
  // Doppler beaming: CCW rotation with the near side at the bottom → the left side approaches.
  float beta = 0.38 * inversesqrt(x) * sinI;
  float D = 1.0 / (1.0 - beta * (-cos(phi)));
  float boost = D * D * sqrt(D);
  float heat = pow(x, -1.15) * D;
  vec3 deep = host * host * 0.85 + host * 0.08;
  vec3 c = mix(deep, host, smoothstep(0.2, 0.6, heat));
  c = mix(c, WHITE_HOT, smoothstep(0.85, 1.45, heat) * 0.8);
  float I = 1.25 * pow(x, -1.6) * prof * dens * boost;
  return vec4(c * I, prof * dens);
}

void main() {
  vec2 p = vLocal;
  float r = length(p);
  float px = uCssPerPx;
  float base = vGeo.x;
  float R = vGeo.y;
  float Rs = max(R, 1e-3);
  float ext = vGeo.z;
  float hl = vGeo.w;
  vec3 host = vivid(vColor.rgb);
  float idle = vState.x;
  float working = vState.y;
  float waiting = vState.z;
  float pulse = vState.w;
  float variant = vMisc.x;
  float depth = vMisc.z;
  int phase = int(vNova.x + 0.5);
  float nt = vNova.y;
  float burst = vNova.z;
  float motion = uMotion;
  float edgeFade = 1.0 - smoothstep(0.8, 1.0, r / ext);
  float ang = atan(p.y, p.x);
  vec2 dirA = r > 1e-4 ? p / r : vec2(1.0, 0.0);

  // Overall light: emission, per-session brightness, erratic waiting pulse, hover emphasis.
  float hf = erratic(uTime, variant);
  float light = vColor.a * vMisc.y * (1.0 + waiting * (0.6 * pulse + 0.35 * motion * (hf - 0.5))) * (1.0 + 0.25 * hl);
  float glowGain = light * (1.0 - 0.18 * depth) * mix(1.0, R / max(base, 1e-3), 0.35);

  // Black-hole morph: the shadow opens from the centre, the star surface fades.
  float wk = smoothstep(0.0, 1.0, working);
  float RhFull = HOLE_FRAC * R;
  float Rh = RhFull * smoothstep(0.02, 0.9, working);
  float surfVis = 1.0 - smoothstep(0.0, 0.85, working);
  float tilt = vDisk.z;
  float cosI = max(1.0 - tilt, 0.08);
  float sinI = sqrt(1.0 - cosI * cosI);
  vec2 pr = rot2(-vDisk.w) * p;           // disk frame: major axis along +x, near side at -y
  vec2 qd = vec2(pr.x, pr.y / cosI);
  float rhoD = length(qd);

  vec3 eBack = vec3(0.0);   // additive light behind the body
  vec3 eFront = vec3(0.0);  // additive light in front of the body
  float aFront = 0.0;       // occlusion by the near half of the disk

  // ---- Metaballs: smooth union of the core (or photon ring) with detaching/merging blobs.
  float dCore = mix(r - R, r - PHOTON * RhFull, wk);
  float dU = dCore;
  int nb = int(vMisc.w + 0.5);
  vec3 blobTint = host;
  if (nb > 0) {
    vec3 tintSum = vec3(0.0);
    float wSum = 0.0;
    for (int k = 0; k < 6; k++) {
      if (k >= nb) break;
      vec4 b = starTexel(vRow, 8 + 2 * k);
      vec3 bc = starTexel(vRow, 9 + 2 * k).rgb;
      vec2 bp = vec2(b.x - vCentre.x, vCentre.y - b.y);
      float d = length(p - bp) - b.z;
      dU = smin(dU, d, b.w * (1.1 * b.z + 0.5 * R + 2.0));
      float w = 1.0 / (1.0 + max(d, 0.0) / (b.z + 1.0));
      tintSum += bc * w;
      wSum += w;
    }
    blobTint = tintSum / max(wSum, 1e-4);
  }
  // How much of this pixel's body is liquid (union material beyond the core).
  float liquid = nb > 0 ? sat((dCore - dU) / (0.18 * Rs + 2.0 * px)) : 0.0;
  if (R <= 0.0 && nb > 0) liquid = 1.0;
  float bodyCov = clamp(0.5 - dU / px, 0.0, 1.0);

  // ---- Star surface (idle / waiting).
  vec3 surf = vec3(0.0);
  if (R > 0.0 && surfVis > 0.0 && r < R + 2.0 * px) {
    float x = min(r / Rs, 1.0);
    float mu = sqrt(max(1.0 - x * x, 0.0));
    vec3 n = vec3(p / Rs, mu);
    float spinS = uTime * 0.035 + variant * 6.0;
    vec3 nr = vec3(n.x * cos(spinS) + n.z * sin(spinS), n.y, -n.x * sin(spinS) + n.z * cos(spinS));
    float freq = clamp(R / 4.5, 2.2, 7.0) * (0.9 + 0.2 * variant);
    float boil = uTime * mix(0.05, 0.28, waiting) * (0.35 + 0.65 * motion);
    vec3 sp = nr * freq + variant * 13.0;
    float g = snoise(sp + vec3(0.0, 0.0, boil)) * 0.65 + snoise(sp * 2.4 + vec3(7.1, 2.3, boil * 1.6)) * 0.35;
    float gran = 1.0 + mix(0.13, 0.3, waiting) * g;
    float limb = 1.0 - 0.32 * (1.0 - mu) - 0.18 * (1.0 - mu) * (1.0 - mu);
    vec3 hot = mix(host, WHITE_HOT, mix(0.55, 0.12, waiting));
    vec3 c = mix(host * 1.05, hot * mix(2.2, 1.5, waiting), pow(mu, 3.0));
    float I = (0.8 + 0.2 * vMisc.y);
    surf = c * limb * gran * I * light * surfVis;
  }

  // ---- Corona: multi-scale falloff with faint streamers; flattens into the disk when working.
  if (R > 0.0) {
    float dc = mix(r, rhoD, wk);
    float e = max(dc - R, 0.0) / Rs;
    float corona = 0.5 * exp(-e * 9.0) + 0.34 * exp(-e * 3.0) + 0.09 * exp(-e * 1.05);
    float sv = variant * 23.0;
    float streak = 0.55 * sin(5.0 * ang + sv + 1.4 * sin(3.0 * ang - sv + uTime * 0.05))
                 + 0.35 * sin(13.0 * ang - 2.0 * sv + 1.1 * sin(7.0 * ang + uTime * 0.08));
    float rays = pow(sat(0.5 + 0.75 * streak), 2.0) * 2.0;
    corona *= mix(1.0, rays, (0.45 + 0.3 * waiting) * smoothstep(0.04, 0.5, e));
    vec3 cc = mix(host, mix(host, WHITE_HOT, 0.45), exp(-e * 5.0));
    float gain = mix(1.0, 1.25, waiting) * (1.0 - 0.7 * wk);
    eBack += cc * corona * gain * glowGain * (1.0 - bodyCov * (1.0 - liquid)) * edgeFade;

    // Very subtle diffraction spikes (same orientation as the bright background stars).
    vec2 sa = rot2(0.785 + 0.11) * p;
    float len = R * (0.7 + 0.6 * vMisc.y);
    float wsp = 0.5 * px;
    float spikes = exp(-abs(sa.y) / wsp) * exp(-abs(sa.x) / len) + exp(-abs(sa.x) / wsp) * exp(-abs(sa.y) / len);
    eFront += mix(host, WHITE_HOT, 0.5) * spikes * 0.16 * glowGain * idle * smoothstep(R, R * 1.3, r) * edgeFade;
  }

  // ---- Black hole (working).
  float shadow = 0.0;
  if (working > 0.001 && R > 0.0) {
    float diskOn = smoothstep(0.08, 0.85, working) * light;
    float Rin = DISK_IN * RhFull;
    float Rout = max(DISK_OUTER * base, Rin * 1.6);
    float RpFull = PHOTON * RhFull;
    float Rp = PHOTON * Rh;
    shadow = clamp((Rh - r) / px + 0.5, 0.0, 1.0) * step(1e-3, Rh);

    vec4 nearD = vec4(0.0);
    vec4 farD = vec4(0.0);
    if (pr.y < 0.0) {
      nearD = diskSample(rhoD, atan(qd.y, qd.x), Rin, Rout, sinI, host);
      // Secondary image of the far side's underside: a thin arc hugging the bottom of the shadow.
      float s2 = (r - RpFull) / (0.3 * RhFull * sinI + 2.0 * px);
      if (s2 > 0.0 && s2 < 1.0) {
        vec4 ds = diskSample(mix(Rin, Rout * 0.8, s2), -atan(pr.y, pr.x), Rin, Rout, sinI, host);
        float wgt = smoothstep(0.0, 0.8, -pr.y / max(r, 1e-3)) * smoothstep(0.0, 0.25, s2) * (1.0 - s2) * sinI;
        eBack += ds.rgb * 0.55 * wgt * diskOn;
      }
    } else {
      // Far half: bent up and over the shadow (the Gargantua arc), continuous at the sides.
      float lam = smoothstep(0.0, 0.8, pr.y / max(r, 1e-3)) * wk * smoothstep(0.0, 0.6, sinI);
      float b2 = max(r * r - lam * RpFull * RpFull, 0.0);
      vec2 src = pr * (sqrt(b2) / max(r, 1e-3));
      vec2 qf = vec2(src.x, src.y / cosI);
      farD = diskSample(length(qf), atan(qf.y, qf.x), Rin, Rout, sinI, host);
    }
    eBack += farD.rgb * diskOn;
    eFront += nearD.rgb * diskOn;
    aFront = sat(nearD.a * 0.45 * smoothstep(0.08, 0.85, working));

    // Photon ring: thin and brilliant, brighter on the approaching (left) side.
    float ringW = max(0.028 * RhFull, 0.6 * px);
    float rx = (r - Rp) / ringW;
    float dop = 1.0 + 0.9 * sinI * (-pr.x / max(r, 1e-3));
    eBack += mix(host, WHITE_HOT, 0.6) * exp(-rx * rx) * 3.2 * dop * light * smoothstep(0.25, 0.9, working);
    // Faint inner rim: light skimming the horizon keeps the shadow round and deep.
    eBack += host * step(r, Rh) * exp(-(Rh - r) / (0.07 * RhFull + px)) * 0.25 * light * wk;
  }

  // ---- Waiting: prominences at the limb.
  if (waiting > 0.001 && R > 0.0) {
    float e = (r - R) / Rs;
    if (e > -0.05 && e < 1.25) {
      float tt = uTime * (0.22 + 0.3 * motion);
      float act = smoothstep(-0.05, 0.4, gnoise(dirA * 1.7 + vec2(variant * 31.0, tt * 0.5)) + 0.1);
      float n = snoise(vec3(dirA * 3.4, e * 2.4 - tt * 1.4) + variant * 5.0) * 0.6
              + snoise(vec3(dirA * 7.5, e * 4.5 - tt * 2.2) + 2.0) * 0.4;
      float height = act * (0.14 + 0.42 * (0.5 + 0.5 * n));
      // Filaments: thin ridges of the advected noise, fading with height.
      float ridge = pow(1.0 - abs(n), 3.0);
      float flame = smoothstep(height, 0.0, e) * smoothstep(-0.05, 0.02, e) * ridge;
      vec3 fc = mix(host, WHITE_HOT, 0.15 * smoothstep(0.15, 0.0, e));
      eBack += fc * flame * 1.1 * waiting * light;
    }
    // Attention rings at irregular intervals.
    for (int i = 0; i < 3; i++) {
      float per = 2.1 + 0.85 * float(i) + 0.6 * variant;
      float tt = uTime / per + float(i) * 0.37 + variant * 3.1;
      float cyc = floor(tt);
      uint hc = pcg(uint(int(cyc) + 100000) * 3u + uint(i) * 7919u + uint(variant * 997.0));
      if (unorm(hc) < 0.3) continue;
      float ph = sat((tt - cyc) * (0.85 + 0.35 * unorm(pcg(hc))));
      float rr = R * (1.04 + 2.75 * easeOutCubic(ph));
      float w = R * (0.006 + 0.03 * ph) + 0.6 * px;
      float rd = (r - rr) / w;
      float a = (1.0 - ph) * (1.0 - ph) * smoothstep(0.0, 0.06, ph);
      eFront += mix(host, WHITE_HOT, 0.25) * exp(-rd * rd) * a * 1.8 * waiting * (0.5 + 0.5 * light) * edgeFade;
    }
  }

  // ---- Supernova extras.
  if (phase == 1) {
    // Implosion: a ring rushing inwards with streaks of light converging on the core.
    float k = nt * nt;
    float Ri = mix(4.9 * base, max(R, 0.35 * base), k);
    float w = base * (0.025 + 0.09 * (1.0 - nt)) + 0.6 * px;
    float rd = (r - Ri) / w;
    // A short wake of fine filaments right behind the converging shell; the core brightens.
    float wake = r < Ri ? exp(-(Ri - r) / (0.18 * base + 0.06 * Ri)) : 0.0;
    float fil = pow(sat(0.5 + 0.6 * snoise(vec3(dirA * 11.0, r / base * 0.5 + uTime * 3.0))), 2.0);
    vec3 shell = mix(host, WHITE_HOT, 0.35);
    // A fainter echo shell lags behind the first one.
    float Ri2 = mix(5.4 * base, max(R, 0.35 * base), k * k);
    float rd2 = (r - Ri2) / (w * 1.6);
    eFront += shell * (exp(-rd * rd) * (0.3 + 1.6 * nt * nt) + exp(-rd2 * rd2) * 0.35 * nt + wake * fil * 0.5 * nt) * edgeFade;
    eBack += host * exp(-(r * r) / (base * base * 2.2)) * 0.5 * nt * nt;
  } else if (phase == 2) {
    // Eclipse: darkness; a pin-prick of light at the singularity announces the burst.
    float pin = smoothstep(0.65, 1.0, nt);
    float s = max(px * 1.1, 0.05 * base);
    eFront += WHITE_HOT * exp(-r * r / (s * s)) * 30.0 * pin * pin + host * exp(-r / (0.45 * base)) * 0.5 * pin * pin;
  } else if (phase == 3 || (phase == 4 && burst > 0.0)) {
    // Burst origin: blinding white-hot point inside a host-coloured halo.
    float s = 0.22 * base;
    eFront += WHITE_HOT * exp(-r * r / (s * s)) * 30.0 * burst
            + host * (exp(-r / (0.45 * base)) * 2.2 + exp(-(r * r) / (base * base * 2.6)) * 0.35) * burst;
  }
  if (phase == 4) {
    // Rebirth: a soft ignition glow while the star calmly re-forms.
    float ig = smoothstep(0.0, 0.2, nt) * (1.0 - smoothstep(0.3, 1.0, nt));
    eBack += (host * (exp(-r / (0.45 * base)) * 1.0 + exp(-(r * r) / (base * base * 4.0)) * 0.2)
            + WHITE_HOT * exp(-r * r / (0.06 * base * base)) * 2.5) * ig * edgeFade;
  }

  // ---- Hover / focus emphasis: a faint, crisp halo ring.
  if (hl > 0.001 && R > 0.0) {
    float rH = max(R * 2.3, R + 14.0);
    float rd = (r - rH) / (0.7 * px);
    eFront += host * exp(-rd * rd) * 0.6 * hl;
  }

  // ---- Body: star surface and liquid in one anti-aliased silhouette, shadow on top.
  vec3 liquidCol = vec3(0.0);
  if (nb > 0) {
    vec3 lc = mix(host, blobTint, 0.5);
    float inner = sat(-dU / (0.3 * Rs + 2.0));
    float rim = pow(1.0 - inner, 3.0);
    float lightL = max(light, 0.35 * float(R <= 0.0));
    liquidCol = (lc * (1.2 + 2.4 * inner * inner) + mix(lc, WHITE_HOT, 0.6) * rim * 1.1) * lightL;
    // Plasma bridge out of the photon ring burns hotter.
    liquidCol *= 1.0 + 0.8 * wk;
    // Soft halo around the liquid where it reaches beyond the core (drops glow like tiny stars).
    float beyond = sat((dCore - max(dU, 0.0)) / (0.25 * Rs + 2.0));
    eBack += lc * exp(-max(dU, 0.0) / (0.18 * Rs + 2.0)) * 0.55 * beyond * lightL * edgeFade;
  }
  float starOpaque = sat(vColor.a * 3.0) * surfVis;
  float bodyA = bodyCov * mix(starOpaque, 0.94, liquid);
  vec3 bodyCol = mix(surf, liquidCol, liquid) * bodyCov;
  bodyCol *= 1.0 - shadow;
  bodyA = max(bodyA, shadow);

  vec3 c = bodyCol + eBack * (1.0 - bodyA);
  c = eFront + c * (1.0 - aFront);
  float alpha = 1.0 - (1.0 - bodyA) * (1.0 - aFront);
  fragColor = vec4(c * HDR_OUT, alpha);
}
`;
