// Agent Universe – Keplerian sub-agent orbits.
//
// Units: one star radius (R). Orbits live in the star's local frame, which co-rotates with the
// universal rotation and the host cluster rotation (pure rotations about the galactic +z axis).
// The star sits at one focus; the planet moves with real Kepler timing (faster at periapsis).
//
// Counter-clockwise guarantee: a closed orbit is seen counter-clockwise on screen exactly when its
// orbit normal points into the camera hemisphere. The camera looks down at the galactic plane at
// elevation φ, so after any rotation θ about +z the facing is
//   dot(Rz(θ)·N, toCamera) ≥ sin(φ − i)       (i = inclination of the orbit plane)
// With φ ≥ 58° (incl. pointer parallax) and i ≤ 40° the facing never drops below sin(18°) ≈ 0.31,
// above the required 0.25. checkOrbitProjection() verifies the projected motion numerically.

import { TAU, DEG } from './util.js';

export const ORBIT_LIMITS = Object.freeze({
  aMin: 3.0, // semi-major axis range in star radii
  aMax: 6.5,
  eMin: 0.08, // eccentricity range (a ≠ b always)
  eMax: 0.5,
  periapsisMin: 2.85, // stays outside the accretion disk (~2.6 R)
  inclinationMin: 4 * DEG,
  inclinationMax: 40 * DEG,
  periodK: 1.45, // seconds per R^1.5 (Kepler's third law), randomized ±
  minFacing: 0.25,
});

/** Build an orbit from classical elements (angles in radians, period in seconds). */
export function makeOrbit(a, e, inclination, node, periapsisArg, period, phase) {
  const cO = Math.cos(node);
  const sO = Math.sin(node);
  const ci = Math.cos(inclination);
  const si = Math.sin(inclination);
  const cw = Math.cos(periapsisArg);
  const sw = Math.sin(periapsisArg);
  // R = Rz(node) · Rx(inclination) · Rz(periapsisArg); P = R·x̂ (periapsis), Q = R·ŷ, N = R·ẑ.
  const P = [cO * cw - sO * sw * ci, sO * cw + cO * sw * ci, sw * si];
  const Q = [-cO * sw - sO * cw * ci, -sO * sw + cO * cw * ci, cw * si];
  const N = [sO * si, -cO * si, ci];
  const b = a * Math.sqrt(1 - e * e);
  return {
    a,
    e,
    b,
    inclination,
    node,
    periapsisArg,
    period,
    n: TAU / period, // mean motion (rad/s)
    M0: phase,
    P,
    Q,
    N,
    periapsis: a * (1 - e),
    apoapsis: a * (1 + e),
  };
}

/**
 * Absolutely randomized orbit: semi-major axis, eccentricity, inclination, node, periapsis
 * argument, period and starting phase are all drawn from `random` (Math.random in production).
 */
export function randomOrbit(random = Math.random) {
  const L = ORBIT_LIMITS;
  const e = L.eMin + (L.eMax - L.eMin) * Math.pow(random(), 1.15);
  const aLow = Math.max(L.aMin, L.periapsisMin / (1 - e));
  const a = aLow + (L.aMax - aLow) * Math.pow(random(), 1.25);
  const inclination = L.inclinationMin + (L.inclinationMax - L.inclinationMin) * random();
  const node = random() * TAU;
  const periapsisArg = random() * TAU;
  const period = L.periodK * Math.pow(a, 1.5) * (0.8 + 0.45 * random());
  const phase = random() * TAU;
  return makeOrbit(a, e, inclination, node, periapsisArg, period, phase);
}

/** Solve Kepler's equation M = E − e·sin(E) for the eccentric anomaly E (Newton–Raphson). */
export function solveKepler(meanAnomaly, e) {
  let M = meanAnomaly % TAU;
  if (M > Math.PI) M -= TAU;
  else if (M < -Math.PI) M += TAU;
  let E = e < 0.8 ? M : Math.sign(M || 1) * Math.PI;
  for (let i = 0; i < 12; i++) {
    const f = E - e * Math.sin(E) - M;
    const step = f / (1 - e * Math.cos(E));
    E -= step;
    if (Math.abs(step) < 1e-10) break;
  }
  return E;
}

/** Local position (star at the focus, units of R) for an eccentric anomaly; writes out[o..o+2]. */
export function orbitPointAtE(orbit, E, out, o = 0) {
  const x = orbit.a * (Math.cos(E) - orbit.e);
  const y = orbit.b * Math.sin(E);
  const { P, Q } = orbit;
  out[o] = x * P[0] + y * Q[0];
  out[o + 1] = x * P[1] + y * Q[1];
  out[o + 2] = x * P[2] + y * Q[2];
  return out;
}

/** Local position for a mean anomaly (real Kepler timing). */
export function orbitPointAtMean(orbit, M, out, o = 0) {
  return orbitPointAtE(orbit, solveKepler(M, orbit.e), out, o);
}

/** Pre-sampled closed polyline of the orbit in local coordinates (uniform in E). */
export function sampleOrbit(orbit, count) {
  const points = new Float32Array(count * 3);
  for (let k = 0; k < count; k++) orbitPointAtE(orbit, (TAU * k) / count, points, k * 3);
  return points;
}

/** Worst-case facing of the orbit normal towards a camera at `elevation` over all z rotations. */
export function orbitMinFacing(orbit, elevation) {
  return Math.sin(elevation - orbit.inclination);
}

/**
 * Numerical counter-clockwise check of one orbit for a given local→view basis.
 * ax / ay are the local-frame vectors that map a local offset to view x (right) and view y (up).
 * Returns the signed projected area (> 0 = CCW) and the smallest angular step around the focus
 * (> 0 everywhere = the planet always moves CCW around its star on screen).
 */
export function checkOrbitProjection(orbit, ax, ay, samples = 120) {
  const p = [0, 0, 0];
  let area = 0;
  let minCross = Infinity;
  let px = 0;
  let py = 0;
  let fx = 0;
  let fy = 0;
  for (let k = 0; k <= samples; k++) {
    // Uniform in mean anomaly = uniform in time, the direction the planet really moves.
    orbitPointAtMean(orbit, (TAU * k) / samples, p);
    const x = p[0] * ax[0] + p[1] * ax[1] + p[2] * ax[2];
    const y = p[0] * ay[0] + p[1] * ay[1] + p[2] * ay[2];
    if (k === 0) {
      fx = x;
      fy = y;
    } else {
      const cross = px * y - py * x;
      area += cross / 2;
      const len = Math.hypot(px, py) * Math.hypot(x, y) || 1;
      minCross = Math.min(minCross, cross / len);
    }
    px = x;
    py = y;
  }
  // Closing segment (k = samples coincides with k = 0, kept for clarity).
  area += (px * fy - py * fx) / 2;
  return { area, minCross, ok: area > 0 && minCross > 0 };
}
