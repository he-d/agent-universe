// Agent Universe – deterministic target layout of hosts and sessions on the galactic plane.
//
// Hosts are packed along a golden-angle spiral around the hidden universal centre, ordered by
// firstSeen: host 0 sits just off the centre, every following host takes the next golden-angle
// direction (plus a small seeded jitter from the host id) at the smallest radius where its whole
// cluster does not overlap the hosts placed before it. Each host's sessions are packed the same
// way around the host anchor. Spacing uses every star's current extent (accretion disk, orbits,
// label room), so the layout breathes with the content. The result only depends on the inputs;
// world.js glides the live positions towards these targets with critically damped springs.

import { GOLDEN_ANGLE, TAU, seededUnit } from './util.js';

export const LAYOUT = Object.freeze({
  sessionGap: 0.4, // extra spacing between the stars of one host (world units = star radii)
  hostGap: 1.0, // extra spacing between host clusters
  firstSessionOffset: 0.38, // × extent: the first star sits off its anchor so it still revolves
  hostJitterAngle: 0.5, // radians, seeded per host id
  firstHostOffset: 0.5, // × cluster radius
});

const px = new Float64Array(1024);
const py = new Float64Array(1024);
const pr = new Float64Array(1024);
const lo = new Float64Array(1024);
const hi = new Float64Array(1024);

/**
 * Smallest radius r ≥ rMin along direction (ux, uy) at which a circle of radius `radius` keeps
 * `gap` distance to the first `count` circles in px/py/pr.
 */
function packRadius(ux, uy, radius, rMin, count, gap) {
  let m = 0;
  for (let k = 0; k < count; k++) {
    const need = radius + pr[k] + gap;
    const b = ux * px[k] + uy * py[k];
    const c = px[k] * px[k] + py[k] * py[k] - need * need;
    const disc = b * b - c;
    if (disc <= 0) continue;
    const s = Math.sqrt(disc);
    if (b + s <= rMin) continue;
    lo[m] = b - s;
    hi[m] = b + s;
    m++;
  }
  let r = rMin;
  let moved = true;
  while (moved) {
    moved = false;
    for (let i = 0; i < m; i++) {
      if (r > lo[i] && r < hi[i]) {
        r = hi[i] + 1e-6;
        moved = true;
      }
    }
  }
  return r;
}

/**
 * @param {Array<{seed:number, sessions:Array<{extent:number, target:{x:number,y:number}}>,
 *   anchorTarget:{x:number,y:number}, radius:number}>} hosts  active hosts ordered by firstSeen,
 *   sessions ordered by createdAt. Writes session.target (relative to the host anchor, in the
 *   cluster frame), host.anchorTarget (relative to the universal centre) and host.radius.
 */
export function computeLayout(hosts) {
  for (const host of hosts) layoutCluster(host);
  layoutHosts(hosts);
}

function layoutCluster(host) {
  const list = host.sessions;
  const n = Math.min(list.length, px.length);
  if (n === 0) {
    host.radius = 0;
    return;
  }
  const base = seededUnit(host.seed, 1) * TAU;
  let radius = 0;
  for (let j = 0; j < n; j++) {
    const e = list[j].extent;
    const a = base + j * GOLDEN_ANGLE;
    const ux = Math.cos(a);
    const uy = Math.sin(a);
    const rMin = j === 0 ? e * LAYOUT.firstSessionOffset + 0.4 : 0;
    const r = packRadius(ux, uy, e, rMin, j, LAYOUT.sessionGap);
    px[j] = r * ux;
    py[j] = r * uy;
    pr[j] = e;
    list[j].target.x = px[j];
    list[j].target.y = py[j];
    radius = Math.max(radius, r + e);
  }
  host.radius = radius;
}

function layoutHosts(hosts) {
  const m = Math.min(hosts.length, px.length);
  for (let i = 0; i < m; i++) {
    const h = hosts[i];
    const jitter = (seededUnit(h.seed, 2) - 0.5) * LAYOUT.hostJitterAngle;
    const a = 0.6 + i * GOLDEN_ANGLE + jitter;
    const ux = Math.cos(a);
    const uy = Math.sin(a);
    // The first host sits slightly off the centre so a few hosts form a balanced triangle
    // instead of a line; every later host packs as close to the centre as it fits.
    const r = packRadius(ux, uy, h.radius, i === 0 ? h.radius * LAYOUT.firstHostOffset : 0, i, LAYOUT.hostGap);
    px[i] = r * ux;
    py[i] = r * uy;
    pr[i] = h.radius;
    h.anchorTarget.x = px[i];
    h.anchorTarget.y = py[i];
  }
}

/**
 * Largest cluster spin (as a multiple of the universal angular speed) that keeps every star of
 * the cluster revolving counter-clockwise around the universal centre. For a star at anchor A
 * plus offset L the angular speed about the centre is ω_u·|W|² + ω_c·(W·L) with W = A + L; it can
 * only turn negative when |L| < |A| < (1 + ρ)|L|, so ρ must stay below |A|/|L| − 1 there.
 */
export function maxClusterSpin(anchorDistance, offsets, safety = 0.75) {
  let limit = Infinity;
  for (const l of offsets) {
    if (l <= 1e-6 || anchorDistance <= l) continue;
    limit = Math.min(limit, (anchorDistance / l - 1) * safety);
  }
  return limit;
}
