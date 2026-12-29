// Agent Universe – packs a Scene into flat Float32Arrays that are uploaded as RGBA32F data
// textures once per frame. All instanced passes are attribute-less: they read their instance data
// with texelFetch(row = gl_InstanceID). Buffers are allocated once at LIMITS size; pack() never
// allocates.
//
// The texel layouts below are mirrored by the GLSL in shaders/*.js (see the T_* defines).

import { LIMITS, NOVA_TIMING } from '../scene.js';

/** Texels per star row: 8 parameter texels + 2 per blob. */
export const STAR_TEXELS = 8 + 2 * LIMITS.blobsPerStar;
/** Texels per planet row: 5 parameter texels + 2 trail points per texel. */
export const PLANET_TEXELS = 5 + LIMITS.trailPoints / 2;
/** Texels per orbit row: colour, count, then one texel (x, y, front, 0) per sample. */
export const ORBIT_TEXELS = 2 + LIMITS.orbitPoints;
export const MAX_PLANETS = LIMITS.stars * LIMITS.planetsPerStar;

/** Accretion-disk texture layers are re-seeded every SPIN_PERIOD radians of spin (bounded shear). */
export const SPIN_PERIOD = 5.0;
/** Lifetime of the GRB shockwave ring in seconds, measured from the start of the burst phase. */
export const SHOCK_DURATION = 2.1;
/** Maximum shockwave radius in units of baseRadius (shared with the GLSL, see shockRadius()). */
export const SHOCK_REACH = 17.0;

const TAU = Math.PI * 2;
const PHASE = { implode: 1, eclipse: 2, burst: 3, rebirth: 4 };

/** Size relations (multiples of baseRadius or radius) shared with the shaders. */
export const SIZES = Object.freeze({
  hole: 0.78, // event-horizon shadow radius / core radius
  diskOuter: 2.6, // accretion-disk outer radius / baseRadius
  lens: 5.5, // gravitational lens window / baseRadius
  corona: 4.2, // corona quad extent / radius
  waitingReach: 4.4, // attention rings and flares / radius
  voidReach: 8.0, // eclipse darkness / baseRadius
});

function positiveMod(value, period) {
  const m = value % period;
  return m < 0 ? m + period : m;
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Shockwave radius at normalised age u (0..1) in units of baseRadius. */
export function shockRadius(u) {
  const k = 1 - u;
  return 1.0 + SHOCK_REACH * (1 - k * k * k);
}

export class ScenePacker {
  constructor() {
    this.starData = new Float32Array(STAR_TEXELS * 4 * LIMITS.stars);
    this.planetData = new Float32Array(PLANET_TEXELS * 4 * MAX_PLANETS);
    this.orbitData = new Float32Array(ORBIT_TEXELS * 4 * MAX_PLANETS);
    this.hostColors = new Float32Array(3 * LIMITS.hostColors);
    this.starCount = 0;
    this.planetBack = 0; // planets with zOrder > 0 occupy rows [0, planetBack)
    this.planetCount = 0; // front planets occupy rows [planetBack, planetCount)
    this.orbitCount = 0;
    this.hostColorCount = 0;
    this.workingCount = 0; // stars that need infall particles
    this.lensCount = 0; // stars that write into the lens/void map
    this.beamCount = 0; // stars with an active gamma-ray burst
    this.blobTotal = 0;
  }

  /**
   * @param {import('../scene.js').Scene} scene
   * @param {number} viewWidth  CSS width used for the beam quad size.
   */
  pack(scene, viewWidth) {
    this.packStars(scene.stars || [], viewWidth);
    this.packPlanets(scene.planets || []);
    this.packOrbits(scene.orbits || []);
    const colors = scene.hostColors || [];
    const n = Math.min(colors.length, LIMITS.hostColors);
    for (let i = 0; i < n; i++) {
      const c = colors[i];
      this.hostColors[i * 3] = c[0];
      this.hostColors[i * 3 + 1] = c[1];
      this.hostColors[i * 3 + 2] = c[2];
    }
    this.hostColorCount = n;
  }

  packStars(stars, viewWidth) {
    const d = this.starData;
    const n = Math.min(stars.length, LIMITS.stars);
    let working = 0;
    let lens = 0;
    let beams = 0;
    let blobTotal = 0;
    for (let i = 0; i < n; i++) {
      const s = stars[i];
      const o = i * STAR_TEXELS * 4;
      const b = Math.max(1, s.baseRadius);
      const R = Math.max(0, s.radius);
      const nova = s.nova;
      const phase = nova ? PHASE[nova.phase] || 0 : 0;
      const novaT = nova ? clamp01(nova.t) : 0;
      const burst = nova ? clamp01(nova.burst) : 0;
      const voidAmt = nova ? clamp01(nova.void) : 0;
      const w = clamp01(s.working);
      const wait = clamp01(s.waiting);
      const blobs = s.blobs || [];
      const blobCount = Math.min(blobs.length, LIMITS.blobsPerStar);

      // Seconds since the burst phase started (drives beam reach and the shockwave), -1 if none.
      let tBurst = -1;
      if (phase === 3) tBurst = novaT * NOVA_TIMING.burst;
      else if (phase === 4) tBurst = NOVA_TIMING.burst + novaT * NOVA_TIMING.rebirth;

      // Quad half-size of the star pass (CSS px).
      let extent = R > 0 ? R * SIZES.corona + 8 : 0;
      if (w > 0.001) extent = Math.max(extent, b * 3.7 + 6);
      if (wait > 0.001) extent = Math.max(extent, R * SIZES.waitingReach + 10);
      if (phase === 1) extent = Math.max(extent, b * 5.4);
      else if (phase === 2) extent = Math.max(extent, b * 2.5);
      else if (phase === 3) extent = Math.max(extent, b * 4.5);
      else if (phase === 4) extent = Math.max(extent, b * 5.0);
      if (s.highlight > 0.001) extent = Math.max(extent, Math.max(R * 2.6, R + 18) + 4);

      // Blobs (absolute CSS positions are kept, the shader works relative to the centre).
      for (let k = 0; k < blobCount; k++) {
        const bl = blobs[k];
        const bo = o + (8 + 2 * k) * 4;
        const dx = bl.x - s.x;
        const dy = bl.y - s.y;
        d[bo] = bl.x;
        d[bo + 1] = bl.y;
        d[bo + 2] = Math.max(0, bl.radius);
        d[bo + 3] = clamp01(bl.blend);
        const c = bl.color || s.color;
        d[bo + 4] = c[0];
        d[bo + 5] = c[1];
        d[bo + 6] = c[2];
        d[bo + 7] = 0;
        extent = Math.max(extent, Math.hypot(dx, dy) + bl.radius * 2.6 + 8);
      }
      blobTotal += blobCount;
      extent = Math.min(extent, 4096);

      // Lens / void map quad half-size.
      let lensExtent = 0;
      if (w > 0.001) lensExtent = b * SIZES.lens;
      if (phase >= 1 && phase <= 3) lensExtent = Math.max(lensExtent, b * SIZES.voidReach);
      if (tBurst >= 0 && tBurst < SHOCK_DURATION) {
        lensExtent = Math.max(lensExtent, b * (shockRadius(tBurst / SHOCK_DURATION) + 4));
      }
      if (lensExtent > 0) lens++;

      // Beam quad half-width (the quad spans the full viewport height).
      let beamHalf = 0;
      if (phase === 3 || (phase === 4 && (burst > 0.002 || novaT < 0.7) && tBurst < SHOCK_DURATION + 0.5)) {
        beamHalf = Math.max(viewWidth * 0.3, b * (SHOCK_REACH + 4));
        beams++;
      }
      if (w > 0.01 && R > 0) working++;

      d[o] = s.x;
      d[o + 1] = s.y;
      d[o + 2] = b;
      d[o + 3] = R;
      d[o + 4] = s.color[0];
      d[o + 5] = s.color[1];
      d[o + 6] = s.color[2];
      d[o + 7] = Math.max(0, s.emission);
      d[o + 8] = clamp01(s.idle);
      d[o + 9] = w;
      d[o + 10] = wait;
      d[o + 11] = clamp01(s.pulse);
      d[o + 12] = positiveMod(s.spin, SPIN_PERIOD);
      d[o + 13] = positiveMod(s.spin + SPIN_PERIOD * 0.5, SPIN_PERIOD);
      d[o + 14] = Math.min(0.9, Math.max(0, s.diskTilt));
      d[o + 15] = positiveMod(s.diskAngle, TAU);
      d[o + 16] = phase;
      d[o + 17] = novaT;
      d[o + 18] = burst;
      d[o + 19] = voidAmt;
      d[o + 20] = clamp01(s.variant);
      d[o + 21] = s.brightness > 0 ? s.brightness : 1;
      d[o + 22] = clamp01(s.depth);
      d[o + 23] = blobCount;
      d[o + 24] = tBurst;
      d[o + 25] = clamp01(s.highlight);
      d[o + 26] = extent;
      d[o + 27] = lensExtent;
      d[o + 28] = beamHalf;
      d[o + 29] = nova ? positiveMod(nova.elapsed, 4096) : 0;
      d[o + 30] = positiveMod(s.spin, TAU * 64);
      d[o + 31] = 0;
    }
    this.starCount = n;
    this.workingCount = working;
    this.lensCount = lens;
    this.beamCount = beams;
    this.blobTotal = blobTotal;
  }

  packPlanets(planets) {
    const n = Math.min(planets.length, MAX_PLANETS);
    let row = 0;
    // Two passes keep both depth groups contiguous: behind-the-star planets first.
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < n; i++) {
        const p = planets[i];
        const behind = p.zOrder > 0;
        if (behind !== (pass === 0)) continue;
        this.writePlanet(row++, p);
      }
      if (pass === 0) this.planetBack = row;
    }
    this.planetCount = row;
  }

  writePlanet(row, p) {
    const d = this.planetData;
    const o = row * PLANET_TEXELS * 4;
    d[o] = p.x;
    d[o + 1] = p.y;
    d[o + 2] = Math.max(0, p.radius);
    d[o + 3] = p.zOrder;
    d[o + 4] = p.color[0];
    d[o + 5] = p.color[1];
    d[o + 6] = p.color[2];
    d[o + 7] = clamp01(p.alpha);
    const l = p.lightDir;
    const len = Math.hypot(l[0], l[1], l[2]) || 1;
    d[o + 8] = l[0] / len;
    d[o + 9] = l[1] / len;
    d[o + 10] = l[2] / len;
    d[o + 11] = Math.max(0, p.lightIntensity);
    d[o + 12] = p.lightColor[0];
    d[o + 13] = p.lightColor[1];
    d[o + 14] = p.lightColor[2];
    d[o + 15] = clamp01(p.variant);
    const trail = p.trail;
    const count = trail ? Math.min(p.trailCount | 0, LIMITS.trailPoints, trail.length >> 1) : 0;
    d[o + 16] = count;
    d[o + 17] = 0;
    d[o + 18] = 0;
    d[o + 19] = 0;
    const t = o + 20;
    for (let k = 0; k < count * 2; k++) d[t + k] = trail[k];
  }

  packOrbits(orbits) {
    const d = this.orbitData;
    const n = Math.min(orbits.length, MAX_PLANETS);
    for (let i = 0; i < n; i++) {
      const orbit = orbits[i];
      const o = i * ORBIT_TEXELS * 4;
      const count = Math.min(orbit.count | 0, LIMITS.orbitPoints, (orbit.points.length / 3) | 0);
      d[o] = orbit.color[0];
      d[o + 1] = orbit.color[1];
      d[o + 2] = orbit.color[2];
      d[o + 3] = clamp01(orbit.alpha);
      d[o + 4] = count;
      d[o + 5] = 0;
      d[o + 6] = 0;
      d[o + 7] = 0;
      const pts = orbit.points;
      let t = o + 8;
      for (let k = 0; k < count; k++) {
        d[t] = pts[k * 3];
        d[t + 1] = pts[k * 3 + 1];
        d[t + 2] = pts[k * 3 + 2];
        d[t + 3] = 0;
        t += 4;
      }
    }
    this.orbitCount = n;
  }
}
