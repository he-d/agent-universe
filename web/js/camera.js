// Agent Universe – perspective camera above the galactic plane.
//
// World: right-handed, galactic plane z = 0, +z points up towards the camera hemisphere.
// The camera looks down at the plane at ~60° elevation with a gentle telephoto field of view,
// so a rotation about +z (counter-clockwise seen from above) stays counter-clockwise on screen.
// One world unit equals the nominal radius of a star; the projected star radius is clamped to a
// readable range and every star-local system (disk, orbits, blobs) is scaled by that radius.

import { DEG, clamp, damp, easeInOutSine } from './util.js';

export const CAMERA = Object.freeze({
  elevation: 60 * DEG,
  fovY: 24 * DEG,
  parallaxAzimuth: 1.2 * DEG,
  parallaxElevation: 1.0 * DEG,
  minPxPerUnit: 5, // auto-framing range of px per world unit (= unclamped star radius)
  maxPxPerUnit: 27,
  starPxMin: 9, // hard clamp of the projected star radius
  starPxMax: 30,
  zoomMin: 0.6,
  zoomMax: 4,
  introSeconds: 3.4,
  introZoom: 0.22,
});

function makeBasis() {
  return { pos: [0, 0, 0], xc: [1, 0, 0], yc: [0, 1, 0], zc: [0, 0, 1] };
}

function setBasis(b, tx, ty, distance, azimuth, elevation) {
  const ce = Math.cos(elevation);
  const se = Math.sin(elevation);
  const ca = Math.cos(azimuth);
  const sa = Math.sin(azimuth);
  b.zc[0] = -sa * ce; // from the target back to the camera
  b.zc[1] = -ca * ce;
  b.zc[2] = se;
  b.yc[0] = sa * se; // screen up
  b.yc[1] = ca * se;
  b.yc[2] = ce;
  b.xc[0] = ca; // screen right
  b.xc[1] = -sa;
  b.xc[2] = 0;
  b.pos[0] = tx + distance * b.zc[0];
  b.pos[1] = ty + distance * b.zc[1];
  b.pos[2] = distance * b.zc[2];
  return b;
}

export class Camera {
  constructor() {
    this.width = 1;
    this.height = 1;
    this.focal = 1;
    this.elevation = CAMERA.elevation;
    this.azimuth = 0;
    this.target = { x: 0, y: 0 };
    this.distance = 100;
    this.fit = { x: 0, y: 0, distance: 100 };
    this.rawFit = { x: 0, y: 0, distance: 100 };
    this.hasFit = false;
    this.zoom = 1;
    this.zoomTarget = 1;
    this.offset = { x: 0, y: 0 };
    this.offsetTarget = { x: 0, y: 0 };
    this.parallax = { x: 0, y: 0 };
    this.parallaxTarget = { x: 0, y: 0 };
    this.insets = { top: 96, right: 40, bottom: 84, left: 40 };
    this.keepOut = []; // screen rects (HUD panels) that stars should not be framed under
    this.fitX = new Float64Array(64);
    this.fitY = new Float64Array(64);
    this.fitE = new Float64Array(64);
    this.fitEy = new Float64Array(64);
    this.fitC = new Float64Array(64);
    this.intro = 0;
    this.fitChoice = 4;
    this.basis = makeBasis();
    this.scratch = makeBasis();
    this.tmp = { x: 0, y: 0, depth: 0, scale: 0 };
    setBasis(this.basis, 0, 0, this.distance, 0, this.elevation);
  }

  setViewport(width, height) {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.focal = this.height / 2 / Math.tan(CAMERA.fovY / 2);
  }

  setInsets(insets) {
    Object.assign(this.insets, insets);
  }

  reset() {
    this.hasFit = false;
    this.zoom = 1;
    this.zoomTarget = 1;
    this.offset.x = this.offset.y = 0;
    this.offsetTarget.x = this.offsetTarget.y = 0;
    this.parallax.x = this.parallax.y = 0;
    this.parallaxTarget.x = this.parallaxTarget.y = 0;
    this.intro = 0;
  }

  /** User reset (double-click / R): back to the automatic framing. */
  resetView() {
    this.zoomTarget = 1;
    this.offsetTarget.x = 0;
    this.offsetTarget.y = 0;
  }

  startIntro() {
    this.intro = CAMERA.introSeconds;
  }

  /** Project a world point with the given basis (defaults to the live camera). */
  project(x, y, z, out, basis = this.basis) {
    const { pos, xc, yc, zc } = basis;
    const dx = x - pos[0];
    const dy = y - pos[1];
    const dz = z - pos[2];
    const vx = dx * xc[0] + dy * xc[1] + dz * xc[2];
    const vy = dx * yc[0] + dy * yc[1] + dz * yc[2];
    const vz = dx * zc[0] + dy * zc[1] + dz * zc[2];
    const depth = Math.max(-vz, 1e-3);
    const s = this.focal / depth;
    out.x = this.width / 2 + vx * s;
    out.y = this.height / 2 - vy * s;
    out.depth = depth;
    out.scale = s;
    return out;
  }

  /** Projected star radius in CSS px for a projection scale (px per world unit). */
  starPixels(scale) {
    return clamp(scale, CAMERA.starPxMin, CAMERA.starPxMax);
  }

  /** Intersect the view ray through a screen point with the galactic plane. */
  screenToPlane(sx, sy, out) {
    const { pos, xc, yc, zc } = this.basis;
    const nx = (sx - this.width / 2) / this.focal;
    const ny = -(sy - this.height / 2) / this.focal;
    const dx = -zc[0] + nx * xc[0] + ny * yc[0];
    const dy = -zc[1] + nx * xc[1] + ny * yc[1];
    const dz = -zc[2] + nx * xc[2] + ny * yc[2];
    if (dz > -1e-6) return null;
    const t = -pos[2] / dz;
    out.x = pos[0] + t * dx;
    out.y = pos[1] + t * dy;
    return out;
  }

  /**
   * Fit all items (world position + extent in star radii + label padding in px) into the
   * viewport minus the HUD insets and clear of the HUD panels. The content may sit slightly off
   * the centre of the available area when that allows a larger scale (e.g. to dodge a corner
   * panel); a small grid of placements is evaluated and the best one wins with hysteresis.
   */
  computeFit(items, count, out) {
    const ins = this.insets;
    const availW = Math.max(60, this.width - ins.left - ins.right);
    const availH = Math.max(60, this.height - ins.top - ins.bottom);
    const baseX = ins.left + availW / 2;
    const baseY = ins.top + availH / 2;
    if (count === 0) {
      out.x = this.hasFit ? this.rawFit.x : 0;
      out.y = this.hasFit ? this.rawFit.y : 0;
      out.distance = this.focal / 18;
      return out;
    }
    let tx;
    let ty;
    let d;
    if (this.hasFit) {
      tx = this.rawFit.x;
      ty = this.rawFit.y;
      d = this.rawFit.distance;
    } else {
      let sx = 0;
      let sy = 0;
      for (let i = 0; i < count; i++) {
        sx += items[i].x;
        sy += items[i].y;
      }
      tx = sx / count;
      ty = sy / count;
      d = this.focal / 18;
    }
    const stepX = availW * 0.07;
    const stepY = availH * 0.07;
    let best = -1;
    let bestD = Infinity;
    const results = this.fitResults || (this.fitResults = Array.from({ length: 9 }, () => ({ x: 0, y: 0, distance: 0, info: null })));
    for (let k = 0; k < 9; k++) {
      const ox = ((k % 3) - 1) * stepX;
      const oy = (Math.floor(k / 3) - 1) * stepY;
      const r = this.solveFit(items, count, baseX + ox, baseY + oy, tx, ty, d, results[k]);
      // Hysteresis: keep the previous placement unless another is clearly better.
      const score = r.distance * (k === this.fitChoice ? 0.97 : 1) * (k === 4 ? 0.99 : 1);
      if (score < bestD) {
        bestD = score;
        best = k;
      }
    }
    this.fitChoice = best;
    const r = results[best];
    this.fitInfo = r.info;
    out.x = r.x;
    out.y = r.y;
    out.distance = r.distance;
    return out;
  }

  /** Fixed-point fit with the content centred at (centerX, centerY). */
  solveFit(items, count, centerX, centerY, tx0, ty0, d0, out) {
    const ins = this.insets;
    const left = ins.left;
    const right = this.width - ins.right;
    const top = ins.top;
    const bottom = this.height - ins.bottom;
    const halfW = Math.max(20, Math.min(centerX - left, right - centerX));
    const halfH = Math.max(20, Math.min(centerY - top, bottom - centerY));
    const dMin = this.focal / CAMERA.maxPxPerUnit;
    const dMax = this.focal / CAMERA.minPxPerUnit;
    const se = Math.sin(CAMERA.elevation);
    const p = this.tmp;
    let tx = tx0;
    let ty = ty0;
    let d = d0;
    if (this.fitX.length < count) {
      this.fitX = new Float64Array(count * 2);
      this.fitY = new Float64Array(count * 2);
      this.fitE = new Float64Array(count * 2);
      this.fitEy = new Float64Array(count * 2);
      this.fitC = new Float64Array(count * 2);
    }
    let info = null;
    for (let iter = 0; iter < 6; iter++) {
      const basis = setBasis(this.scratch, tx, ty, d, 0, CAMERA.elevation);
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < count; i++) {
        const it = items[i];
        this.project(it.x, it.y, it.z, p, basis);
        const r = this.starPixels(p.scale);
        const ex = it.ext * r + it.padX;
        const ey = it.ext * r * 0.92 + it.padY;
        this.fitX[i] = p.x;
        this.fitY[i] = p.y;
        this.fitE[i] = ex;
        this.fitEy[i] = ey;
        this.fitC[i] = (it.core || 3) * r + 10;
        if (p.x - ex < minX) minX = p.x - ex;
        if (p.x + ex > maxX) maxX = p.x + ex;
        if (p.y - ey < minY) minY = p.y - ey;
        if (p.y + ey > maxY) maxY = p.y + ey;
      }
      let ratio = Math.max((maxX - minX) / (2 * halfW), (maxY - minY) / (2 * halfH), 1e-3);
      // HUD panels: every core (disk + label room) must stay clear of every panel once the
      // framing is scaled about the content centre; it may escape horizontally or vertically.
      // Each item/panel pair yields the zoom ratio it needs and the tightest one wins, so the
      // constraint is a proper fixed point instead of switching on and off. Faint outer orbits
      // may pass under the translucent panels.
      const bx = (minX + maxX) / 2;
      const by = (minY + maxY) / 2;
      let need = 0;
      for (const rect of this.keepOut) {
        const rx0 = rect.x - 8;
        const ry0 = rect.y - 8;
        const rx1 = rect.x + rect.w + 8;
        const ry1 = rect.y + rect.h + 8;
        for (let i = 0; i < count; i++) {
          const c = this.fitC[i];
          const x0 = this.fitX[i] - c - bx;
          const x1 = this.fitX[i] + c - bx;
          const y0 = this.fitY[i] - c - by;
          const y1 = this.fitY[i] + c - by;
          let kx;
          if (rx0 > centerX) kx = x1 > 1e-6 ? (rx0 - centerX) / x1 : Infinity;
          else if (rx1 < centerX) kx = x0 < -1e-6 ? (centerX - rx1) / -x0 : Infinity;
          else kx = 0;
          let ky;
          if (ry0 > centerY) ky = y1 > 1e-6 ? (ry0 - centerY) / y1 : Infinity;
          else if (ry1 < centerY) ky = y0 < -1e-6 ? (centerY - ry1) / -y0 : Infinity;
          else ky = 0;
          const k = Math.max(kx, ky);
          if (k > 0.3) need = Math.max(need, 1 / k);
        }
      }
      info = { bbox: ratio, panels: need, pxPerUnit: this.focal / d };
      ratio = Math.max(ratio, need);
      const k = this.focal / d;
      tx += (bx - centerX) / k;
      ty -= (by - centerY) / (k * se);
      d = clamp(d * clamp(ratio, 0.6, 1.6), dMin, dMax);
    }
    out.x = tx;
    out.y = ty;
    out.distance = d;
    out.info = info;
    return out;
  }

  /** Zoom by `factor` keeping the plane point under (sx, sy) in place. */
  zoomAt(sx, sy, factor) {
    const next = clamp(this.zoomTarget * factor, CAMERA.zoomMin, CAMERA.zoomMax);
    const point = this.screenToPlane(sx, sy, { x: 0, y: 0 });
    if (point && next > 1.02) {
      const ratio = this.zoomTarget / next;
      const fx = point.x - this.fit.x;
      const fy = point.y - this.fit.y;
      this.offsetTarget.x = fx - (fx - this.offsetTarget.x) * ratio;
      this.offsetTarget.y = fy - (fy - this.offsetTarget.y) * ratio;
    } else if (next <= 1.02) {
      this.offsetTarget.x = 0;
      this.offsetTarget.y = 0;
    }
    this.zoomTarget = next;
  }

  setPointer(nx, ny) {
    this.parallaxTarget.x = clamp(nx, -1, 1);
    this.parallaxTarget.y = clamp(ny, -1, 1);
  }

  update(dt, items, count) {
    this.computeFit(items, count, this.rawFit);
    if (!this.hasFit) {
      this.fit.x = this.rawFit.x;
      this.fit.y = this.rawFit.y;
      this.fit.distance = this.rawFit.distance;
      this.hasFit = true;
    } else {
      this.fit.x = damp(this.fit.x, this.rawFit.x, 1.15, dt);
      this.fit.y = damp(this.fit.y, this.rawFit.y, 1.15, dt);
      this.fit.distance = Math.exp(damp(Math.log(this.fit.distance), Math.log(this.rawFit.distance), 1.0, dt));
    }
    this.zoom = Math.exp(damp(Math.log(this.zoom), Math.log(this.zoomTarget), 7, dt));
    this.offset.x = damp(this.offset.x, this.offsetTarget.x, 7, dt);
    this.offset.y = damp(this.offset.y, this.offsetTarget.y, 7, dt);
    this.parallax.x = damp(this.parallax.x, this.parallaxTarget.x, 2.4, dt);
    this.parallax.y = damp(this.parallax.y, this.parallaxTarget.y, 2.4, dt);
    let introZoom = 1;
    if (this.intro > 0) {
      this.intro = Math.max(0, this.intro - dt);
      introZoom = 1 + CAMERA.introZoom * easeInOutSine(this.intro / CAMERA.introSeconds);
    }
    this.target.x = this.fit.x + this.offset.x;
    this.target.y = this.fit.y + this.offset.y;
    this.distance = this.fit.distance / (this.zoom * introZoom);
    this.azimuth = this.parallax.x * CAMERA.parallaxAzimuth;
    this.elevation = CAMERA.elevation - this.parallax.y * CAMERA.parallaxElevation;
    setBasis(this.basis, this.target.x, this.target.y, this.distance, this.azimuth, this.elevation);
  }

  /** Re-apply the current pose without advancing any smoothing (used for frozen frames). */
  refresh() {
    setBasis(this.basis, this.target.x, this.target.y, this.distance, this.azimuth, this.elevation);
  }

  /** Effective zoom relative to the automatic framing (scene.zoom). */
  get viewZoom() {
    return this.fit.distance / this.distance;
  }
}
