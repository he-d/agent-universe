// Agent Universe – render lab: a visual test bench and tuning tool for gfx/renderer.js.
//
// Builds synthetic Scenes with the scene.js factories (no server, no world.js):
//   ?preset=idle|working|waiting|implode|eclipse|burst|rebirth|metaball|mixed|stress
//   ?t=<seconds>&freeze=1   deterministic frozen frame (for screenshots)
//   ?ui=0                   hide the control panel      ?q=<0..1>  quality
//   ?n=<stars>&p=<planets per star>   stress size (max LIMITS)   ?rm=1  reduced motion
// Exposes window.lab (state, measure(seconds)) and window.labReady for automation.

import {
  LIMITS,
  NOVA_TIMING,
  createScene,
  createStar,
  createPlanet,
  createOrbit,
  hostColorLinear,
  hslToLinearRgb,
  validateScene,
} from '../js/scene.js';
import { createRenderer } from '../js/gfx/renderer.js';

const TAU = Math.PI * 2;
const NOVA_TOTAL = NOVA_TIMING.implode + NOVA_TIMING.eclipse + NOVA_TIMING.burst + NOVA_TIMING.rebirth;
const NOVA_GAP = 2.6; // idle seconds between looped supernovae
const HUES = [212, 328, 164, 36, 268, 4, 118, 190];
const UNIVERSE_SPEED = 0.02; // rad/s, counter-clockwise

const params = new URLSearchParams(location.search);
const frozen = params.get('freeze') === '1';
const clampNum = (v, lo, hi, fallback) => {
  if (v === null || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
};

const state = {
  preset: params.get('preset') || 'mixed',
  time: clampNum(params.get('t'), 0, 1e6, 0),
  speed: 1,
  paused: false,
  quality: clampNum(params.get('q'), 0, 1, 1),
  reducedMotion: params.get('rm') === '1' || matchMedia('(prefers-reduced-motion: reduce)').matches,
  working: null, // slider overrides for the focus star (null = preset value)
  waiting: null,
  tilt: null,
  blend: null, // null = automatic blob animation
  novaStart: null, // lab time of a manually triggered supernova on the focus star
  systems: [],
  pointer: { x: 0, y: 0 },
};

// ---------------------------------------------------------------------------------------------
// Deterministic randomness

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const easeOutCubic = (x) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);

// ---------------------------------------------------------------------------------------------
// Synthetic systems

/**
 * @param {object} o  key, hue, dx, dy (fractions of the half short side), base (CSS px at 1080p),
 *   working, waiting, tilt, angle, planets (count), nova (loop offset in s or null), blobs (mode)
 */
function makeSystem(o, rnd) {
  const sys = {
    key: o.key,
    hue: o.hue,
    color: hostColorLinear(o.hue),
    dx: o.dx,
    dy: o.dy,
    base: o.base,
    variant: o.variant ?? rnd(),
    brightness: o.brightness ?? 0.88 + rnd() * 0.24,
    working: o.working || 0,
    waiting: o.waiting || 0,
    tilt: o.tilt ?? 0.45,
    angle: o.angle ?? (rnd() - 0.5) * 0.8,
    nova: o.nova ?? null,
    blobs: o.blobs || null,
    spin: 0,
    star: createStar(o.key),
    planets: [],
    blobList: [],
  };
  for (let j = 0; j < (o.planets || 0); j++) {
    const a = 3.3 + 0.85 * j + rnd() * 0.5;
    sys.planets.push({
      a,
      e: 0.05 + rnd() * 0.3,
      inc: 0.75 + rnd() * 0.6,
      node: rnd() * TAU,
      phase: rnd() * TAU,
      period: 8 * Math.pow(a / 3.5, 1.5) * (0.85 + rnd() * 0.3),
      size: 0.2 + rnd() * 0.13,
      color: hslToLinearRgb(o.hue + (rnd() - 0.5) * 90, 0.42 + rnd() * 0.2, 0.5 + rnd() * 0.1),
      variant: rnd(),
      planet: createPlanet(`${o.key}/p${j}`, o.key),
      orbit: createOrbit(`${o.key}/p${j}`, o.key),
    });
  }
  for (let k = 0; k < LIMITS.blobsPerStar; k++) {
    sys.blobList.push({ x: 0, y: 0, radius: 0, blend: 0, color: sys.color });
  }
  return sys;
}

function novaOffset(phase) {
  const T = NOVA_TIMING;
  if (phase === 'implode') return T.implode * 0.62;
  if (phase === 'eclipse') return T.implode + T.eclipse * 0.55;
  if (phase === 'burst') return T.implode + T.eclipse + T.burst * 0.2;
  return T.implode + T.eclipse + T.burst + T.rebirth * 0.3;
}

function trio(rnd, o) {
  return [
    makeSystem({ key: 'a', hue: 212, dx: 0, dy: 0, base: 26, planets: 3, tilt: 0.55, ...o }, rnd),
    makeSystem({ key: 'b', hue: 328, dx: -0.66, dy: 0.42, base: 15, planets: 2, tilt: 0.3, angle: 0.35, ...o, nova: null }, rnd),
    makeSystem({ key: 'c', hue: 164, dx: 0.7, dy: -0.44, base: 11, planets: 1, tilt: 0.15, angle: -0.5, ...o, nova: null }, rnd),
  ];
}

function scatter(rnd, n, planetsFor, stateFor) {
  const list = [];
  const aspect = innerWidth / Math.max(1, innerHeight);
  for (let i = 0; i < n; i++) {
    const r = 0.95 * Math.sqrt((i + 0.5) / n);
    const a = i * 2.399963 + 0.4;
    const s = stateFor(i);
    list.push(
      makeSystem(
        {
          key: `s${i}`,
          hue: HUES[i % 4 === 3 ? 3 : i % 3],
          dx: r * Math.cos(a) * Math.min(1.7, Math.pow(aspect, 0.85)),
          dy: r * Math.sin(a),
          base: (n > 20 ? 8 : 12) + rnd() * (n > 20 ? 5 : 9),
          planets: planetsFor(i),
          tilt: 0.12 + rnd() * 0.55,
          ...s,
        },
        rnd,
      ),
    );
  }
  return list;
}

function buildSystems(preset) {
  const rnd = mulberry32(0x5eed + preset.length * 977);
  switch (preset) {
    case 'idle':
      return trio(rnd, {});
    case 'working':
      return trio(rnd, { working: 1 });
    case 'waiting':
      return trio(rnd, { waiting: 1 });
    case 'implode':
    case 'eclipse':
    case 'burst':
    case 'rebirth':
      return trio(rnd, { nova: novaOffset(preset) });
    case 'metaball':
      return [
        makeSystem({ key: 'a', hue: 212, dx: -0.55, dy: 0.05, base: 26, blobs: 'detach' }, rnd),
        makeSystem({ key: 'b', hue: 328, dx: 0.5, dy: -0.12, base: 22, working: 1, tilt: 0.45, blobs: 'detach' }, rnd),
        makeSystem({ key: 'c', hue: 164, dx: 0.05, dy: 0.62, base: 13, waiting: 1, blobs: 'detach' }, rnd),
      ];
    case 'stress': {
      const n = Math.round(clampNum(params.get('n'), 0, LIMITS.stars, 12));
      const p = params.get('p');
      const perStar = [4, 3, 4, 3, 4, 3, 3, 4, 3, 3, 3, 3];
      return scatter(
        rnd,
        n,
        (i) => (p !== null ? Math.round(clampNum(p, 0, LIMITS.planetsPerStar, 3)) : perStar[i % perStar.length]),
        (i) => ({
          working: i % 3 === 1 ? 1 : 0,
          waiting: i % 6 === 2 ? 1 : 0,
          nova: i === 4 ? 0 : i === 9 ? 3.1 : null,
          blobs: i === 7 ? 'detach' : null,
        }),
      );
    }
    default: {
      const n = 9;
      return scatter(
        rnd,
        n,
        (i) => [3, 2, 4, 0, 2, 3, 1, 2, 3][i],
        (i) => ({
          working: i === 1 || i === 5 ? 1 : 0,
          waiting: i === 3 ? 1 : 0,
          nova: i === 7 ? 1.0 : null,
          blobs: i === 2 ? 'detach' : null,
        }),
      );
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Simulation (a small stand-in for world.js)

function erraticPulse(t, v) {
  const x = 0.5 + 0.32 * Math.sin(5.3 * t + v * 9) + 0.22 * Math.sin(8.9 * t + v * 3) * Math.sin(2.3 * t + v);
  return Math.min(1, Math.max(0, x));
}

/** Supernova state for `elapsed` seconds into the sequence (null when finished). */
function novaAt(elapsed, base) {
  const T = NOVA_TIMING;
  const e = elapsed;
  if (e < 0 || e >= NOVA_TOTAL) return null;
  const tBurst = e - T.implode - T.eclipse;
  const env = tBurst < 0 ? 0 : tBurst < 0.05 ? smooth(0, 0.05, tBurst) : Math.exp(-(tBurst - 0.05) * 1.7);
  if (e < T.implode) {
    const t = e / T.implode;
    return { phase: 'implode', t, elapsed: e, burst: 0, void: smooth(0.4, 1, t) * 0.55, radius: base * (1 + 0.12 * Math.sin(t * Math.PI)) * (1 - 0.55 * t * t), emission: 1 + 0.5 * t };
  }
  if (e < T.implode + T.eclipse) {
    const t = (e - T.implode) / T.eclipse;
    return { phase: 'eclipse', t, elapsed: e, burst: 0, void: 1, radius: base * 0.45 * (1 - smooth(0, 0.3, t)), emission: 1.5 * (1 - smooth(0, 0.25, t)) };
  }
  if (e < T.implode + T.eclipse + T.burst) {
    const t = tBurst / T.burst;
    return { phase: 'burst', t, elapsed: e, burst: env, void: 1 - smooth(0, 0.35, t), radius: 0, emission: 0 };
  }
  const t = (e - T.implode - T.eclipse - T.burst) / T.rebirth;
  return { phase: 'rebirth', t, elapsed: e, burst: env * (1 - smooth(0.1, 0.55, t)), void: 0, radius: base * easeOutCubic(smooth(0.12, 1, t)), emission: smooth(0.08, 0.85, t) };
}

const scene = createScene();
const hostColorPool = HUES.map((h) => hostColorLinear(h));

function buildScene(t, dt) {
  const w = innerWidth;
  const h = innerHeight;
  const unit = Math.min(w, h) / 2;
  const scale = Math.min(1, Math.max(0.55, Math.min(w, h) / 1080));
  const rotation = t * UNIVERSE_SPEED;
  const ca = Math.cos(rotation);
  const sa = Math.sin(rotation);
  scene.time = t;
  scene.dt = dt;
  scene.viewport.width = w;
  scene.viewport.height = h;
  scene.viewport.dpr = devicePixelRatio || 1;
  scene.center.x = w / 2;
  scene.center.y = h / 2;
  scene.rotation = rotation;
  scene.parallax.x += (state.pointer.x - scene.parallax.x) * Math.min(1, dt * 3);
  scene.parallax.y += (state.pointer.y - scene.parallax.y) * Math.min(1, dt * 3);
  scene.zoom = 1;
  scene.reducedMotion = state.reducedMotion;
  scene.stars.length = 0;
  scene.planets.length = 0;
  scene.orbits.length = 0;
  scene.hostColors.length = 0;
  let flash = 0;
  const usedHues = new Set();

  state.systems.forEach((sys, index) => {
    const focus = index === 0;
    const s = sys.star;
    const base = sys.base * scale;
    // Universal CCW rotation of the star position (screen y down, see scene.js conventions).
    const ox = sys.dx * unit;
    const oy = sys.dy * unit;
    s.x = w / 2 + ox * ca + oy * sa;
    s.y = h / 2 - ox * sa + oy * ca;
    s.depth = index / Math.max(1, state.systems.length - 1);
    s.baseRadius = base;
    s.color = sys.color;
    s.hue = sys.hue;
    s.variant = sys.variant;
    s.brightness = sys.brightness;
    let working = focus && state.working !== null ? state.working : sys.working;
    let waiting = focus && state.waiting !== null ? state.waiting : sys.waiting;
    if (working + waiting > 1) waiting = 1 - working;
    s.diskTilt = state.tilt !== null ? state.tilt : sys.tilt;
    s.diskAngle = sys.angle + rotation;

    // Supernova: looped per preset, or triggered from the panel on the focus star.
    let nova = null;
    if (focus && state.novaStart !== null) {
      nova = novaAt(t - state.novaStart, base);
      if (!nova && t - state.novaStart > NOVA_TOTAL) state.novaStart = null;
    } else if (sys.nova !== null) {
      nova = novaAt((t + sys.nova) % (NOVA_TOTAL + NOVA_GAP), base);
    }
    if (nova) {
      working = 0;
      waiting = 0;
    }
    s.working = working;
    s.waiting = waiting;
    s.idle = Math.max(0, 1 - working - waiting);
    s.pulse = erraticPulse(t, sys.variant);
    sys.spin = frozen ? t * 1.7 * working : sys.spin + dt * 1.7 * working;
    s.spin = sys.spin;
    const breathe = 1 + 0.035 * Math.sin(t * 0.9 + sys.variant * 6);
    s.radius = base * breathe * (1 + waiting * (0.72 + 0.12 * s.pulse)) * (1 - 0.05 * working);
    s.emission = 1;
    s.nova = null;
    if (nova) {
      s.radius = nova.radius;
      s.emission = nova.emission;
      s.nova = nova;
      flash = Math.max(flash, nova.burst * 0.85);
    }
    s.highlight = 0;

    // Blobs: sub-agents detaching from / merging into the core.
    s.blobs = [];
    if (sys.blobs === 'detach' && !nova) {
      const R = s.radius;
      for (let k = 0; k < 3; k++) {
        const b = sys.blobList[k];
        let d;
        if (state.blend !== null) d = 0.2 + 0.75 * (1 - state.blend);
        else d = 0.5 - 0.5 * Math.cos(TAU * (t / 6 + k / 3));
        const ang = sys.variant * TAU + (k * TAU) / 3 + t * 0.15;
        const dist = R * (working > 0.5 ? 0.95 : 0.55) + R * 2.0 * d;
        b.x = s.x + Math.cos(ang) * dist;
        b.y = s.y - Math.sin(ang) * dist;
        b.radius = base * 0.3;
        b.blend = state.blend !== null ? state.blend : 1 - smooth(0.25, 0.85, d);
        s.blobs.push(b);
      }
    }

    // Planets on Kepler ellipses (CCW), as blobs while imploding.
    const implode = nova && nova.phase === 'implode' ? nova.t : -1;
    const gone = nova && nova.phase !== 'implode';
    const loopT = sys.nova !== null ? (t + sys.nova) % (NOVA_TOTAL + NOVA_GAP) : 0;
    const planetAlpha = sys.nova !== null && !nova ? smooth(NOVA_TOTAL, NOVA_TOTAL + 1.2, loopT) : 1;
    sys.planets.forEach((pl, j) => {
      if (gone) return;
      const node = pl.node + rotation;
      const pos = keplerPosition(pl, t, base, node);
      if (implode >= 0) {
        if (s.blobs.length >= LIMITS.blobsPerStar) return;
        const k = implode * implode;
        const spiral = implode * 2.2;
        const bx = pos.X * (1 - k);
        const by = pos.Y * (1 - k);
        const b = sys.blobList[s.blobs.length];
        b.x = s.x + bx * Math.cos(spiral) - by * Math.sin(spiral);
        b.y = s.y - (bx * Math.sin(spiral) + by * Math.cos(spiral));
        b.radius = pl.size * base * (1 - 0.35 * implode);
        b.blend = smooth(0.15, 0.8, implode);
        s.blobs.push(b);
        return;
      }
      const p = pl.planet;
      p.x = s.x + pos.X;
      p.y = s.y - pos.Y;
      p.radius = Math.max(2.2, pl.size * base);
      p.zOrder = Math.max(-1, Math.min(1, -pos.Z / (0.6 * base)));
      p.color = pl.color;
      const len = Math.hypot(pos.X, pos.Y, pos.Z) || 1;
      p.lightDir[0] = -pos.X / len;
      p.lightDir[1] = -pos.Y / len;
      p.lightDir[2] = -pos.Z / len;
      p.lightColor = [0.5 + 0.5 * sys.color[0], 0.5 + 0.5 * sys.color[1], 0.5 + 0.5 * sys.color[2]];
      p.lightIntensity = Math.min(2, s.emission * (1 + 0.4 * waiting));
      p.alpha = planetAlpha;
      p.variant = pl.variant;
      p.trailCount = LIMITS.trailPoints;
      for (let k = 0; k < LIMITS.trailPoints; k++) {
        const q = keplerPosition(pl, t - k * (1.2 / LIMITS.trailPoints), base, node);
        p.trail[k * 2] = s.x + q.X;
        p.trail[k * 2 + 1] = s.y - q.Y;
      }
      scene.planets.push(p);
      const o = pl.orbit;
      o.count = LIMITS.orbitPoints;
      o.color = pl.color;
      o.alpha = 0.55 * planetAlpha;
      for (let k = 0; k < o.count; k++) {
        const q = orbitPoint(pl, (k / o.count) * TAU, base, node);
        o.points[k * 3] = s.x + q.X;
        o.points[k * 3 + 1] = s.y - q.Y;
        o.points[k * 3 + 2] = q.Z > 0 ? 1 : -1;
      }
      scene.orbits.push(o);
    });
    scene.stars.push(s);
    if (!usedHues.has(sys.hue)) {
      usedHues.add(sys.hue);
      if (scene.hostColors.length < LIMITS.hostColors) scene.hostColors.push(sys.color);
    }
  });
  scene.flash = Math.min(1, state.reducedMotion ? flash * 0.35 : flash);
  // Stars arrive sorted far → near.
  scene.stars.sort((a, b) => b.depth - a.depth);
  return scene;
}

const kp = { X: 0, Y: 0, Z: 0 };
function orbitPoint(pl, E, base, node) {
  const a = pl.a * base;
  const x = a * (Math.cos(E) - pl.e);
  const y = a * Math.sqrt(1 - pl.e * pl.e) * Math.sin(E);
  const yi = y * Math.cos(pl.inc);
  kp.Z = y * Math.sin(pl.inc);
  kp.X = x * Math.cos(node) - yi * Math.sin(node);
  kp.Y = x * Math.sin(node) + yi * Math.cos(node);
  return kp;
}
function keplerPosition(pl, t, base, node) {
  const M = (TAU * t) / pl.period + pl.phase;
  let E = M;
  for (let i = 0; i < 5; i++) E -= (E - pl.e * Math.sin(E) - M) / (1 - pl.e * Math.cos(E));
  return orbitPoint(pl, E, base, node);
}

// ---------------------------------------------------------------------------------------------
// Renderer, loop and measurement

const canvas = document.getElementById('view');
const errorBox = document.getElementById('error');
function showError(error) {
  errorBox.hidden = false;
  errorBox.textContent = `${error.code || 'ERROR'}: ${error.message}`;
}

let renderer = null;
try {
  renderer = createRenderer(canvas, { onError: showError });
} catch (error) {
  showError(error);
}

function applySize() {
  if (renderer) renderer.resize(innerWidth, innerHeight, devicePixelRatio || 1);
}
addEventListener('resize', applySize);
applySize();
if (renderer) renderer.setQuality(state.quality);

let last = performance.now();
let frames = 0;
let fpsAccum = 0;
let fpsFrames = 0;
let measure = null;
const statsEl = document.getElementById('stats');

function loop(now) {
  const real = Math.min(0.1, Math.max(0, (now - last) / 1000));
  last = now;
  if (measure) {
    measure.samples.push(real * 1000);
    if (now >= measure.until) {
      const s = measure.samples.slice(1).sort((a, b) => a - b);
      const avg = s.reduce((x, y) => x + y, 0) / Math.max(1, s.length);
      measure.resolve({ frames: s.length, avgMs: avg, p50Ms: s[Math.floor(s.length * 0.5)], p95Ms: s[Math.floor(s.length * 0.95)], maxMs: s[s.length - 1] });
      measure = null;
    }
  }
  const dt = frozen || state.paused ? 0 : real * state.speed;
  state.time += dt;
  if (renderer) {
    const sc = buildScene(state.time, dt);
    if (frames % 240 === 0) {
      const problems = validateScene(sc);
      if (problems.length) console.warn('Scene contract violated:', problems.slice(0, 5));
    }
    renderer.render(sc);
  }
  frames++;
  fpsAccum += real;
  fpsFrames++;
  if (fpsAccum >= 0.5) {
    const st = renderer ? renderer.stats() : { drawCalls: 0, renderScale: 0 };
    statsEl.textContent =
      `${(fpsFrames / fpsAccum).toFixed(0)} fps · ${((fpsAccum / fpsFrames) * 1000).toFixed(1)} ms\n` +
      `${st.drawCalls} draw calls · scale ${st.renderScale.toFixed(2)}\n` +
      `${scene.stars.length} stars · ${scene.planets.length} planets · t=${state.time.toFixed(2)} s`;
    fpsAccum = 0;
    fpsFrames = 0;
  }
  if (frames === 4) window.labReady = true;
  requestAnimationFrame(loop);
}

window.lab = {
  state,
  /** Frame-time statistics from requestAnimationFrame deltas over `seconds`. */
  measure(seconds = 5) {
    return new Promise((resolve) => {
      measure = { until: performance.now() + seconds * 1000, samples: [], resolve };
    });
  },
  renderer: () => renderer,
  /**
   * GPU-synchronous cost per frame: renders `frames` frames back to back and forces completion
   * with a 1-pixel readback after each (lab only; the renderer itself never reads back).
   */
  benchmark(frames = 120) {
    if (!renderer) return null;
    const gl = canvas.getContext('webgl2');
    const pixel = new Uint8Array(4);
    const t0 = state.time;
    const times = [];
    for (let i = 0; i < frames; i++) {
      const start = performance.now();
      renderer.render(buildScene(t0 + i / 60, 1 / 60));
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    const avg = times.reduce((x, y) => x + y, 0) / frames;
    return { frames, avgMs: avg, p50Ms: times[frames >> 1], p95Ms: times[Math.floor(frames * 0.95)], stats: renderer.stats() };
  },
};

// ---------------------------------------------------------------------------------------------
// Panel

const $ = (id) => document.getElementById(id);
const panel = $('panel');
if (params.get('ui') === '0') panel.hidden = true;

function focusValues() {
  const sys = state.systems[0];
  return {
    working: state.working ?? (sys ? sys.working : 0),
    waiting: state.waiting ?? (sys ? sys.waiting : 0),
    tilt: state.tilt ?? (sys ? sys.tilt : 0.45),
  };
}

function syncPanel() {
  const v = focusValues();
  $('preset').value = state.preset;
  $('working').value = v.working;
  $('waiting').value = v.waiting;
  $('tilt').value = v.tilt;
  $('blend').value = state.blend ?? 1;
  $('speed').value = state.speed;
  $('quality').value = state.quality;
  $('workingOut').textContent = Number(v.working).toFixed(2);
  $('waitingOut').textContent = Number(v.waiting).toFixed(2);
  $('tiltOut').textContent = Number(v.tilt).toFixed(2);
  $('blendOut').textContent = state.blend === null ? 'auto' : state.blend.toFixed(2);
  $('speedOut').textContent = `${state.speed.toFixed(2)}×`;
  $('qualityOut').textContent = state.quality.toFixed(2);
  $('pause').textContent = state.paused ? 'Resume' : 'Pause';
}

function setPreset(name) {
  state.preset = name;
  state.systems = buildSystems(name);
  state.working = null;
  state.waiting = null;
  state.tilt = null;
  state.novaStart = null;
  const url = new URL(location.href);
  url.searchParams.set('preset', name);
  history.replaceState(null, '', url);
  syncPanel();
}

$('preset').addEventListener('change', (e) => setPreset(e.target.value));
$('working').addEventListener('input', (e) => {
  state.working = Number(e.target.value);
  syncPanel();
});
$('waiting').addEventListener('input', (e) => {
  state.waiting = Number(e.target.value);
  syncPanel();
});
$('tilt').addEventListener('input', (e) => {
  state.tilt = Number(e.target.value);
  syncPanel();
});
$('blend').addEventListener('input', (e) => {
  state.blend = Number(e.target.value);
  syncPanel();
});
$('speed').addEventListener('input', (e) => {
  state.speed = Number(e.target.value);
  syncPanel();
});
$('quality').addEventListener('input', (e) => {
  state.quality = Number(e.target.value);
  if (renderer) renderer.setQuality(state.quality);
  syncPanel();
});
$('nova').addEventListener('click', () => {
  state.novaStart = state.time;
});
$('autoBlend').addEventListener('click', () => {
  state.blend = null;
  syncPanel();
});
$('pause').addEventListener('click', () => {
  state.paused = !state.paused;
  syncPanel();
});
$('lose').addEventListener('click', () => {
  const gl = canvas.getContext('webgl2');
  const ext = gl && gl.getExtension('WEBGL_lose_context');
  if (!ext) return;
  ext.loseContext();
  setTimeout(() => ext.restoreContext(), 1000);
});
addEventListener('pointermove', (e) => {
  state.pointer.x = (e.clientX / innerWidth) * 2 - 1;
  state.pointer.y = (e.clientY / innerHeight) * 2 - 1;
});

setPreset(state.preset);
requestAnimationFrame((now) => {
  last = now;
  loop(now);
});
