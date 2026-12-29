// Agent Universe – world simulation.
//
// Consumes server `state` messages, diffs them into long-lived entities (hosts, sessions = stars,
// sub-agents = planets) and advances everything in time: layout springs, the universal
// counter-clockwise rotation, host cluster rotation, kinetic state weights, the supernova
// timeline, metaball spawning/merging and Kepler orbits. buildScene() projects the result through
// the perspective camera into the frozen render contract (scene.js).

import {
  LIMITS,
  NOVA_TIMING,
  createScene,
  createStar,
  createPlanet,
  createOrbit,
  hostColorLinear,
  hslToLinearRgb,
} from './scene.js';
import {
  TAU,
  DEG,
  clamp,
  clamp01,
  lerp,
  smoothstep,
  easeOutCubic,
  easeInCubic,
  easeInQuad,
  easeOutQuad,
  easeInOutCubic,
  easeInOutSine,
  damp,
  springStep,
  hashString,
  hash2,
  seededUnit,
  noise1,
  fbm1,
  expRandom,
} from './util.js';
import { ORBIT_LIMITS, randomOrbit, orbitPointAtMean, sampleOrbit, orbitMinFacing, checkOrbitProjection } from './orbits.js';
import { Camera, CAMERA } from './camera.js';
import { computeLayout, maxClusterSpin } from './layout.js';

export const MOTION = Object.freeze({
  universePeriod: 720, // s per counter-clockwise revolution of the whole universe (12 min)
  clusterSpinMin: 1.4, // host cluster spin as a multiple of the universal angular speed
  clusterSpinMax: 2.4, //   → one cluster revolution per 5–8.5 min (limited, see layout.maxClusterSpin)
  reducedFactor: 0.45, // global speed factor with prefers-reduced-motion
  layoutOmega: 2.1, // critically damped layout springs (settle in ~2 s)
  igniteDuration: 1.5,
  igniteStagger: 0.24,
  igniteIntroDelay: 0.45,
  dissolveFade: 1.4,
  dissolveMergeWait: 2.4,
  spawnDuration: 1.8,
  mergeDuration: 1.5,
  spawnInterval: 0.3,
  mergeInterval: 0.24,
  weightDuration: 1.0,
  waitingWeightDuration: 0.45,
  trailSeconds: 1.2,
  breathAmplitude: 0.04,
  waitingExpansion: 0.7,
  spinSpeed: 2.6, // rad/s of the vortex while working
  novaReplayWindow: 1500, // ms
});

const STATUSES = ['idle', 'working', 'waiting'];
const HISTORY = 110;
const HISTORY_INTERVAL = 1 / 72;
const NOVA_END = NOVA_TIMING.implode + NOVA_TIMING.eclipse + NOVA_TIMING.burst + NOVA_TIMING.rebirth;

export const sessionKey = (hostId, sessionId) => `${hostId}\n${sessionId}`;

function normStatus(value) {
  return value === 'working' || value === 'waiting' ? value : 'idle';
}

function agentCount(value) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.min(n, 9999) : 0;
}

function setOneHot(out, status) {
  out.idle = status === 'idle' ? 1 : 0;
  out.working = status === 'working' ? 1 : 0;
  out.waiting = status === 'waiting' ? 1 : 0;
  return out;
}

function hostHex(hue) {
  const s = 0.85;
  const l = 0.62;
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const h = hue / 360;
  const ch = (t) => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    let v;
    if (x < 1 / 6) v = p + (q - p) * 6 * x;
    else if (x < 1 / 2) v = q;
    else if (x < 2 / 3) v = p + (q - p) * (2 / 3 - x) * 6;
    else v = p;
    return Math.round(v * 255)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${ch(h + 1 / 3)}${ch(h)}${ch(h - 1 / 3)}`;
}

function mixWhite(color, k) {
  return [lerp(color[0], 1, k), lerp(color[1], 1, k), lerp(color[2], 1, k)];
}

export class World {
  constructor(options = {}) {
    this.camera = new Camera();
    this.scene = createScene();
    this.reset(options);
  }

  /** Drop every entity and restart the clock (used by freeze() for deterministic frames). */
  reset(options = {}) {
    this.random = options.random || this.random || Math.random;
    this.reducedMotion = options.reducedMotion ?? this.reducedMotion ?? false;
    this.quality = this.quality ?? 1;
    this.hosts = new Map();
    this.sessions = new Map();
    this.activeHosts = [];
    this.layoutDirty = true;
    this.time = 0;
    this.rotation = 0;
    this.planetSeq = 0;
    this.highlightKey = null;
    this.lastServerTime = 0;
    this.fitItems = [];
    this.labelPad = this.labelPad || { x: 26, y: 20 };
    this.viewport = this.viewport || { width: 1, height: 1, dpr: 1 };
    this.tmpP = { x: 0, y: 0, depth: 0, scale: 0 };
    this.tmpQ = { x: 0, y: 0, depth: 0, scale: 0 };
    this.camera.reset();
    this.scene.stars.length = 0;
    this.scene.planets.length = 0;
    this.scene.orbits.length = 0;
  }

  setViewport(width, height, dpr) {
    this.viewport.width = width;
    this.viewport.height = height;
    this.viewport.dpr = dpr;
    this.camera.setViewport(width, height);
  }

  setInsets(insets, labelPad) {
    this.camera.setInsets(insets);
    if (labelPad) Object.assign(this.labelPad, labelPad);
  }

  setHighlight(key) {
    this.highlightKey = key || null;
  }

  // -------------------------------------------------------------------------------------------
  // Message diffing

  upsertHost(h, order) {
    const id = String(h.id ?? h.hostId ?? '');
    let host = this.hosts.get(id);
    if (!host) {
      const seed = hashString(id);
      host = {
        id,
        seed,
        label: id,
        hue: seed % 360,
        color: null,
        firstSeen: Number.MAX_SAFE_INTEGER,
        order,
        anchorTarget: { x: 0, y: 0 },
        ax: { x: 0, v: 0 },
        ay: { x: 0, v: 0 },
        wx: 0,
        wy: 0,
        placed: false,
        spin: seededUnit(seed, 5) * TAU,
        rhoBase: lerp(MOTION.clusterSpinMin, MOTION.clusterSpinMax, seededUnit(seed, 6)),
        rho: 0,
        radius: 0,
        sessions: [],
        linear: [1, 1, 1],
      };
      host.rho = host.rhoBase;
      this.hosts.set(id, host);
      this.layoutDirty = true;
    }
    if (typeof h.label === 'string' && h.label.trim()) host.label = h.label;
    if (Number.isFinite(h.hue)) host.hue = ((h.hue % 360) + 360) % 360;
    host.color = typeof h.color === 'string' && /^#[0-9a-f]{6}$/i.test(h.color) ? h.color : hostHex(host.hue);
    if (Number.isFinite(h.firstSeen)) host.firstSeen = h.firstSeen;
    host.order = order;
    host.linear = hostColorLinear(host.hue);
    return host;
  }

  /**
   * Apply one server message. `info.snapshot` marks the first message after (re)connecting:
   * its novas are only replayed when they happened less than 1.5 s ago.
   */
  applyMessage(msg, info = {}) {
    if (!msg || msg.type !== 'state' || !Array.isArray(msg.sessions)) return;
    const snapshot = !!info.snapshot;
    const serverTime = Number(msg.serverTime) || Date.now();
    this.lastServerTime = serverTime;
    const hosts = Array.isArray(msg.hosts) ? msg.hosts : [];
    for (let i = 0; i < hosts.length; i++) if (hosts[i] && hosts[i].id != null) this.upsertHost(hosts[i], i);

    const novaKeys = new Set();
    for (const ev of Array.isArray(msg.events) ? msg.events : []) {
      if (ev && ev.kind === 'nova') novaKeys.add(sessionKey(ev.hostId, ev.sessionId));
    }
    if (snapshot) {
      for (const s of msg.sessions) {
        const age = serverTime - Number(s && s.lastNovaAt);
        if (s && s.lastNovaAt != null && age >= 0 && age < MOTION.novaReplayWindow) novaKeys.add(sessionKey(s.hostId, s.sessionId));
      }
    }

    let living = 0;
    for (const ent of this.sessions.values()) if (ent.life !== 'dissolving') living++;
    const intro = living === 0;
    let newCount = 0;
    const seen = new Set();
    for (let i = 0; i < msg.sessions.length; i++) {
      const s = msg.sessions[i];
      if (!s || s.hostId == null || s.sessionId == null) continue;
      const key = sessionKey(s.hostId, s.sessionId);
      if (seen.has(key)) continue;
      seen.add(key);
      const host = this.hosts.get(String(s.hostId)) || this.upsertHost({ id: s.hostId }, hosts.length + i);
      let ent = this.sessions.get(key);
      const nova = novaKeys.has(key);
      if (!ent) {
        const delay = nova ? 0 : intro ? MOTION.igniteIntroDelay + newCount * MOTION.igniteStagger : 0;
        ent = this.createSession(key, s, host, delay);
        if (nova) {
          ent.life = 'alive';
          ent.fade = 1;
        }
        this.sessions.set(key, ent);
        newCount++;
      } else if (ent.life === 'dissolving') {
        this.revive(ent);
      }
      ent.order = i;
      ent.data = s;
      ent.host = host;
      ent.createdAt = Number(s.createdAt) || ent.createdAt;
      if (nova) this.startNova(ent);
      this.applyUpdate(ent, normStatus(s.status), agentCount(s.subAgentCount));
    }
    for (const ent of this.sessions.values()) {
      if (!seen.has(ent.key) && ent.life !== 'dissolving') this.dissolve(ent);
    }
    this.layoutDirty = true;
    if (intro && newCount > 0) this.camera.startIntro();
  }

  createSession(key, s, host, delay) {
    const seed = Number.isFinite(Number(s.seed)) && s.seed !== null ? Number(s.seed) >>> 0 : hashString(key);
    const status = normStatus(s.status);
    const hueOffset = (seededUnit(seed, 13) - 0.5) * 10;
    const hue = (((host.hue + hueOffset) % 360) + 360) % 360;
    const color = hostColorLinear(hue);
    const ent = {
      key,
      hostId: String(s.hostId),
      sessionId: String(s.sessionId),
      data: s,
      host,
      seed,
      order: 0,
      createdAt: Number(s.createdAt) || 0,
      variant: seededUnit(seed, 11),
      brightness: 0.85 + 0.3 * seededUnit(seed, 12),
      hueOffset,
      hue,
      color,
      lightColor: mixWhite(color, 0.45),
      colorHue: host.hue,
      breathPeriod: 5 + seededUnit(seed, 14),
      breathPhase: seededUnit(seed, 11) * TAU,
      diskIncl: (24 + 16 * seededUnit(seed, 15)) * DEG,
      diskRoll: (seededUnit(seed, 16) - 0.5) * 0.6,
      diskPhase: seededUnit(seed, 17) * TAU,
      z: (seededUnit(seed, 18) - 0.5) * 0.6,
      pulseSeed: hash2(seed, 19),
      // layout (offset from the host anchor in the cluster frame)
      sx: { x: 0, v: 0 },
      sy: { x: 0, v: 0 },
      target: { x: 0, y: 0 },
      placed: false,
      extent: 3.5,
      fitExtent: 3.0,
      world: { x: 0, y: 0, z: 0 },
      frameAngle: 0,
      ax: [1, 0, 0],
      ay: [0, 1, 0],
      az: [0, 0, 1],
      // lifecycle
      life: 'igniting',
      lifeT: -delay,
      fade: 0,
      dissolveT: 0,
      fadeT: 0,
      fadeV: 0,
      fadeFrom: 1,
      dead: false,
      // kinetic state
      status,
      weights: setOneHot({}, status),
      wFrom: setOneHot({}, status),
      wTo: setOneHot({}, status),
      wT: 1,
      wDur: 1,
      statusChangedAt: this.time,
      spin: seededUnit(seed, 20) * TAU,
      spinSpeed: status === 'working' ? MOTION.spinSpeed : 0.06,
      pulse: 0,
      spikeT: 10,
      spikeAmp: 0,
      nextSpikeAt: 0,
      stateRadius: 1,
      stateEmission: 1,
      coreR: 0,
      emission: 0,
      nova: null,
      queued: null,
      pendingNovas: 0,
      // planets
      planets: [],
      agentTarget: agentCount(s.subAgentCount),
      planetCooldown: 0.25,
      // render + HUD
      highlight: 0,
      star: createStar(key),
      depthRaw: 0,
      screen: { x: 0, y: 0, r: 0, baseR: 0, halo: 0, visible: false, alpha: 0 },
    };
    ent.star.color = color;
    ent.star.hue = hue;
    ent.star.variant = ent.variant;
    ent.star.brightness = ent.brightness;
    return ent;
  }

  refreshColor(ent) {
    if (ent.colorHue === ent.host.hue) return;
    ent.colorHue = ent.host.hue;
    ent.hue = (((ent.host.hue + ent.hueOffset) % 360) + 360) % 360;
    ent.color = hostColorLinear(ent.hue);
    ent.lightColor = mixWhite(ent.color, 0.45);
    ent.star.color = ent.color;
    ent.star.hue = ent.hue;
  }

  applyUpdate(ent, status, agents) {
    if (ent.life === 'dissolving') return;
    if (ent.nova) {
      ent.queued = { status, agents };
      return;
    }
    this.transitionTo(ent, status);
    ent.agentTarget = agents;
  }

  transitionTo(ent, status, duration) {
    if (ent.status === status && ent.wT >= 1 && ent.weights[status] >= 0.999) return;
    if (ent.status !== status) ent.statusChangedAt = this.time;
    ent.status = status;
    for (const k of STATUSES) ent.wFrom[k] = ent.weights[k];
    setOneHot(ent.wTo, status);
    ent.wT = 0;
    ent.wDur = duration ?? (status === 'waiting' ? MOTION.waitingWeightDuration : MOTION.weightDuration);
  }

  dissolve(ent) {
    if (ent.life === 'igniting' && ent.lifeT <= 0) {
      ent.dead = true;
      ent.life = 'dissolving';
      return;
    }
    ent.life = 'dissolving';
    ent.dissolveT = 0;
    ent.fadeT = 0;
    ent.fadeV = 0;
    ent.fadeFrom = Math.max(ent.fade, 0.001);
    ent.queued = null;
    ent.agentTarget = 0;
    let k = 0;
    for (const p of ent.planets) {
      if (p.state === 'spawning' || p.state === 'orbit') {
        this.startMerge(p, 'merging', MOTION.mergeDuration * 0.8, k * 0.1);
        k++;
      }
    }
  }

  revive(ent) {
    ent.life = 'igniting';
    ent.lifeT = MOTION.igniteDuration * (1 - Math.cbrt(1 - clamp01(ent.fade)));
    ent.dead = false;
  }

  /** Dissolve everything gracefully (used when switching between demo and live data). */
  dissolveAll() {
    for (const ent of this.sessions.values()) if (ent.life !== 'dissolving') this.dissolve(ent);
    this.layoutDirty = true;
  }

  // -------------------------------------------------------------------------------------------
  // Supernova

  startNova(ent) {
    if (ent.life === 'dissolving') return;
    if (ent.nova) {
      ent.pendingNovas = Math.min(1, ent.pendingNovas + 1);
      return;
    }
    ent.nova = { phase: 'implode', t: 0, elapsed: 0, burst: 0, void: 0, radius: 1, emission: 1 };
    ent.queued = null;
    this.transitionTo(ent, 'idle', NOVA_TIMING.implode);
    let k = 0;
    for (const p of ent.planets) {
      const delay = Math.min(k * 0.035, 0.3);
      const duration = (NOVA_TIMING.implode - delay) * (0.82 + 0.18 * this.random());
      this.startMerge(p, 'imploding', duration, delay);
      k++;
    }
  }

  updateNova(ent, dt) {
    const n = ent.nova;
    const T = NOVA_TIMING;
    n.elapsed += dt;
    const e = n.elapsed;
    const t1 = T.implode;
    const t2 = t1 + T.eclipse;
    const t3 = t2 + T.burst;
    const tb = e - t2;
    let burst = 0;
    if (tb > 0) {
      // Sharp attack, smooth exponential decay that fades out early in the rebirth.
      burst = tb < 0.07 ? easeOutQuad(tb / 0.07) : Math.exp(-(tb - 0.07) / 0.5);
      burst *= 1 - smoothstep(T.burst + 0.25, T.burst + 1.0, tb);
    }
    let radius;
    let emission;
    let voidV;
    if (e < t1) {
      n.phase = 'implode';
      n.t = e / T.implode;
      radius = 1 - 0.18 * easeInCubic(n.t);
      emission = 1 + 0.45 * easeInQuad(n.t);
      voidV = 0.45 * smoothstep(0.7, 1, n.t);
    } else if (e < t2) {
      n.phase = 'eclipse';
      n.t = (e - t1) / T.eclipse;
      const k = easeOutCubic(clamp01(n.t / 0.35));
      radius = 0.82 * (1 - k);
      emission = 1.45 * (1 - k);
      voidV = lerp(0.45, 1, easeOutCubic(clamp01(n.t / 0.5)));
    } else if (e < t3) {
      n.phase = 'burst';
      n.t = (e - t2) / T.burst;
      radius = 0.13 * burst;
      emission = 1.15 * burst;
      voidV = lerp(1, 0.55, smoothstep(0, 1, n.t));
    } else {
      n.phase = 'rebirth';
      n.t = clamp01((e - t3) / T.rebirth);
      const k = easeInOutSine(smoothstep(0.04, 1, n.t));
      radius = Math.max(0.13 * burst, k);
      emission = Math.max(1.15 * burst, k);
      voidV = 0.55 * (1 - smoothstep(0, 0.75, n.t));
    }
    n.burst = clamp01(burst);
    n.void = clamp01(voidV);
    n.radius = radius;
    n.emission = emission;
    if (e >= NOVA_END) this.finishNova(ent);
  }

  finishNova(ent) {
    ent.nova = null;
    const q = ent.queued;
    ent.queued = null;
    if (q) {
      this.transitionTo(ent, q.status);
      ent.agentTarget = q.agents;
    }
    ent.planetCooldown = 0.2;
    if (ent.pendingNovas > 0 && ent.life !== 'dissolving') {
      ent.pendingNovas--;
      this.startNova(ent);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Planets (sub-agents)

  spawnPlanet(ent) {
    const orbit = randomOrbit(this.random);
    const key = `${ent.key}\n#${++this.planetSeq}`;
    const hue = ent.host.hue + (this.random() - 0.5) * 80;
    const color = hslToLinearRgb(hue, 0.18 + 0.5 * this.random(), 0.4 + 0.28 * this.random());
    const p = {
      key,
      orbit,
      M: orbit.M0,
      state: 'spawning',
      st: 0,
      dur: MOTION.spawnDuration,
      accel: 0,
      radius: 0.2 + 0.14 * this.random(),
      color,
      variant: this.random(),
      alpha: 0,
      alpha0: 0,
      orbitAlpha: 0,
      orbitAlpha0: 0,
      blobRadius: 0,
      blend: 1,
      scale: 0,
      scale0: 1,
      dist0: 1,
      local: new Float64Array(3),
      orbitPos: new Float64Array(3),
      hist: new Float32Array(HISTORY * 3),
      histT: new Float64Array(HISTORY),
      histHead: -1,
      histCount: 0,
      orbitLocal: sampleOrbit(orbit, LIMITS.orbitPoints),
      render: createPlanet(key, ent.key),
      orbitRender: createOrbit(key, ent.key),
      blob: { x: 0, y: 0, radius: 0, blend: 1, color: ent.color },
      lastCross: null,
      prevOx: 0,
      prevOy: 0,
      hasPrev: false,
      dead: false,
    };
    p.orbitRender.color = mixWhite(ent.color, 0.3);
    ent.planets.push(p);
    return p;
  }

  startMerge(p, kind, duration, delay = 0) {
    p.scale0 = p.scale > 0 ? Math.min(p.scale, 1.2) : 1;
    p.dist0 = -1; // captured when the (possibly staggered) merge really starts
    p.alpha0 = p.alpha;
    p.orbitAlpha0 = p.orbitAlpha;
    p.state = kind;
    p.st = -delay;
    p.dur = Math.max(0.2, duration);
    p.accel = kind === 'imploding' ? 9 : 5;
  }

  updatePlanet(ent, p, dt, motion) {
    p.st += dt;
    const u = p.dur > 0 ? clamp01(p.st / p.dur) : 1;
    const merging = p.state === 'merging' || p.state === 'imploding';
    const speed = merging && p.st > 0 ? 1 + p.accel * u * u : 1;
    p.M += p.orbit.n * speed * dt * motion;
    orbitPointAtMean(p.orbit, p.M, p.orbitPos);
    const len = Math.hypot(p.orbitPos[0], p.orbitPos[1], p.orbitPos[2]) || 1;
    let scale = 1;
    if (p.state === 'spawning') {
      // Liquid detachment: a blob swells at the core surface (blend 1), stretches outwards and
      // pinches off near the core (blend 1 → 0), then flies as a free drop to its orbit where it
      // cross-fades into the planet.
      const core = Math.max(ent.coreR, 0.6);
      const d0 = core * 0.75;
      const d1 = core * 1.3;
      const d2 = Math.max(core * 2.15, 2.2);
      let dist;
      if (u < 0.3) dist = lerp(d0, d1, easeOutCubic(u / 0.3));
      else if (u < 0.6) dist = lerp(d1, d2, easeInOutSine((u - 0.3) / 0.3));
      else dist = lerp(d2, len, easeInOutCubic((u - 0.6) / 0.4));
      scale = dist / len;
      p.blobRadius = p.radius * (1.3 - 0.35 * smoothstep(0.45, 0.65, u)) * easeOutCubic(clamp01(u / 0.3)) * (1 - smoothstep(0.78, 1, u));
      p.blend = 1 - smoothstep(0.3, 0.6, u);
      p.alpha = smoothstep(0.72, 0.98, u);
      p.orbitAlpha = smoothstep(0.45, 1, u);
      if (u >= 1) {
        p.state = 'orbit';
        p.blobRadius = 0;
        p.blend = 0;
      }
    } else if (p.state === 'orbit') {
      p.alpha = 1;
      p.orbitAlpha = 1;
      p.blobRadius = 0;
      p.blend = 0;
    } else if (p.st <= 0) {
      scale = p.scale0; // staggered start: keep circling until it is this planet's turn
    } else {
      // Leave the orbit and spiral in (accelerating), turn into a free drop near the core, touch
      // the surface and fuse (blend 0 → 1), then get absorbed into the centre.
      if (p.dist0 < 0) p.dist0 = Math.hypot(p.local[0], p.local[1], p.local[2]) || p.orbit.a;
      const core = Math.max(ent.coreR, 0.5);
      const dA = Math.min(p.dist0, Math.max(core * 2.15, 2.0));
      const dB = core * 1.15;
      const dC = core * 0.2;
      let dist;
      if (u < 0.55) dist = lerp(p.dist0, dA, easeInCubic(u / 0.55));
      else if (u < 0.8) dist = lerp(dA, dB, easeInOutSine((u - 0.55) / 0.25));
      else dist = lerp(dB, dC, easeInCubic((u - 0.8) / 0.2));
      scale = dist / len;
      p.alpha = p.alpha0 * (1 - smoothstep(0.48, 0.62, u));
      p.orbitAlpha = p.orbitAlpha0 * (1 - smoothstep(0, 0.35, u));
      p.blobRadius = p.radius * 1.25 * smoothstep(0.46, 0.6, u) * (1 - smoothstep(0.84, 1, u));
      p.blend = smoothstep(0.55, 0.82, u);
      if (u >= 1) p.dead = true;
    }
    p.scale = scale;
    p.local[0] = p.orbitPos[0] * scale;
    p.local[1] = p.orbitPos[1] * scale;
    p.local[2] = p.orbitPos[2] * scale;
    if (p.alpha > 0.01) {
      // Fixed-interval samples; the live position is always the trail's first point anyway.
      if (p.histCount === 0 || this.time - p.histT[p.histHead] >= HISTORY_INTERVAL) {
        p.histHead = (p.histHead + 1) % HISTORY;
        p.histCount = Math.min(p.histCount + 1, HISTORY);
        const o = p.histHead * 3;
        p.hist[o] = p.local[0];
        p.hist[o + 1] = p.local[1];
        p.hist[o + 2] = p.local[2];
        p.histT[p.histHead] = this.time;
      }
    } else {
      p.histCount = 0;
    }
  }

  updatePlanets(ent, dt, motion) {
    for (let i = ent.planets.length - 1; i >= 0; i--) {
      const p = ent.planets[i];
      this.updatePlanet(ent, p, dt, motion);
      if (p.dead) ent.planets.splice(i, 1);
    }
    if (ent.nova || ent.life === 'dissolving') return;
    if (ent.life === 'igniting' && ent.lifeT < MOTION.igniteDuration * 0.7) return;
    ent.planetCooldown -= dt;
    if (ent.planetCooldown > 0) return;
    const desired = Math.min(ent.agentTarget, LIMITS.planetsPerStar);
    let active = 0;
    let transitioning = 0;
    for (const p of ent.planets) {
      if (p.state === 'spawning' || p.state === 'orbit') active++;
      if (p.state !== 'orbit') transitioning++;
    }
    if (desired > active) {
      if (transitioning < LIMITS.blobsPerStar - 1) {
        this.spawnPlanet(ent);
        ent.planetCooldown = MOTION.spawnInterval * (0.8 + 0.5 * this.random());
      }
    } else if (desired < active) {
      let pool = ent.planets.filter((p) => p.state === 'orbit');
      if (!pool.length) pool = ent.planets.filter((p) => p.state === 'spawning');
      if (pool.length) {
        const p = pool[Math.floor(this.random() * pool.length)];
        this.startMerge(p, 'merging', MOTION.mergeDuration, 0);
        ent.planetCooldown = MOTION.mergeInterval;
      }
    }
  }

  // -------------------------------------------------------------------------------------------
  // Per-frame simulation

  updateLife(ent, dt) {
    if (ent.life === 'igniting') {
      ent.lifeT += dt;
      const u = clamp01(ent.lifeT / MOTION.igniteDuration);
      ent.fade = smoothstep(0, 0.75, u);
      if (u >= 1) {
        ent.life = 'alive';
        ent.fade = 1;
      }
    } else if (ent.life === 'alive') {
      ent.fade = 1;
    } else {
      ent.dissolveT += dt;
      if (ent.nova) return;
      const waitForPlanets = ent.planets.length > 0 && ent.dissolveT < MOTION.dissolveMergeWait;
      if (!waitForPlanets) ent.fadeT += dt;
      ent.fadeV = clamp01(ent.fadeT / MOTION.dissolveFade);
      ent.fade = ent.fadeFrom * (1 - easeInOutSine(ent.fadeV));
      if (ent.fadeV >= 1) ent.dead = true;
    }
  }

  updateKinetics(ent, dt) {
    if (ent.wT < 1) {
      ent.wT = Math.min(1, ent.wT + dt / ent.wDur);
      const k = easeInOutSine(ent.wT);
      for (const s of STATUSES) ent.weights[s] = clamp01(lerp(ent.wFrom[s], ent.wTo[s], k));
    }
    const w = ent.weights;
    const t = this.time;
    const rm = this.reducedMotion;
    this.updatePulse(ent, dt);
    const spinTarget = (w.working * MOTION.spinSpeed + w.waiting * 0.25 + w.idle * 0.06) * (rm ? 0.5 : 1);
    ent.spinSpeed = damp(ent.spinSpeed, spinTarget, 1.4, dt);
    ent.spin += ent.spinSpeed * dt;

    const breath = Math.sin((TAU * t) / ent.breathPeriod + ent.breathPhase) * MOTION.breathAmplitude * (rm ? 0.5 : 1);
    const jitter = noise1(t * (rm ? 3 : 7.5), ent.pulseSeed + 3) * 0.022;
    const rIdle = 1 + breath;
    const rWork = 0.97 + breath * 0.25;
    const rWait = 1 + MOTION.waitingExpansion + 0.17 * (ent.pulse - 0.3) + jitter;
    ent.stateRadius = w.idle * rIdle + w.working * rWork + w.waiting * rWait;
    ent.stateEmission = w.idle + w.working * 1.06 + w.waiting * (1.08 + 0.32 * ent.pulse);

    let lifeR = 1;
    let lifeE = 1;
    if (ent.life === 'igniting') {
      const u = clamp01(ent.lifeT / MOTION.igniteDuration);
      lifeR = easeOutCubic(u);
      lifeE = smoothstep(0, 0.3, u) * (1 + 0.35 * Math.sin(Math.PI * clamp01((u - 0.1) / 0.8)));
    } else if (ent.life === 'dissolving') {
      lifeR = lerp(1, 0.65, easeInCubic(ent.fadeV)) * Math.min(1, ent.fadeFrom * 1.2);
      lifeE = ent.fade;
    }
    const novaR = ent.nova ? ent.nova.radius : 1;
    const novaE = ent.nova ? ent.nova.emission : 1;
    ent.coreR = Math.max(0, ent.stateRadius * novaR * lifeR);
    ent.emission = clamp(ent.stateEmission * novaE * lifeE, 0, 1.5);
  }

  /** Erratic attention pulse: layered noise plus occasional sharp spikes (Poisson timed). */
  updatePulse(ent, dt) {
    const w = ent.weights.waiting;
    if (w <= 0.001) {
      ent.pulse = damp(ent.pulse, 0, 6, dt);
      return;
    }
    const t = this.time;
    const rm = this.reducedMotion;
    const speed = rm ? 0.5 : 1;
    const base = 0.34 + 0.24 * fbm1(t * 1.4 * speed, ent.pulseSeed, 3) + 0.08 * noise1(t * 4.3 * speed, ent.pulseSeed + 11);
    ent.spikeT += dt;
    if (t >= ent.nextSpikeAt) {
      ent.spikeT = 0;
      ent.spikeAmp = (rm ? 0.18 : 0.38) + (rm ? 0.12 : 0.5) * this.random();
      const double = !rm && this.random() < 0.28;
      ent.nextSpikeAt = t + (double ? 0.16 + 0.1 * this.random() : 0.3 + expRandom(this.random, rm ? 2.6 : 1.25));
    }
    const s = ent.spikeT;
    const env = s < 0.05 ? s / 0.05 : Math.exp(-(s - 0.05) / 0.2);
    ent.pulse = clamp01(base + ent.spikeAmp * env);
  }

  updateExtents(ent, dt) {
    let apo = 0;
    for (const p of ent.planets) {
      if (p.state === 'spawning' || p.state === 'orbit') apo = Math.max(apo, p.orbit.apoapsis + p.radius);
    }
    const coreExtent = 2.75 + 0.6 * ent.weights.waiting;
    // Layout spacing lets neighbouring orbits interleave a little (they are faint guide lines);
    // cores, disks and the inner orbits stay clear. The camera fit uses the full extent.
    const layoutTarget = Math.max(2.8, 0.42 * apo + 0.9) + 0.25;
    const fitTarget = Math.max(coreExtent, apo);
    ent.extent = damp(ent.extent, layoutTarget, 1.3, dt);
    ent.fitExtent = damp(ent.fitExtent, fitTarget, 1.6, dt);
  }

  rebuildOrder() {
    for (const host of this.hosts.values()) host.sessions.length = 0;
    const list = [...this.sessions.values()].sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
    for (const ent of list) ent.host.sessions.push(ent);
    this.activeHosts = [...this.hosts.values()]
      .filter((h) => h.sessions.length > 0)
      .sort((a, b) => a.firstSeen - b.firstSeen || a.order - b.order || (a.id < b.id ? -1 : 1));
    for (const host of this.hosts.values()) if (!host.sessions.length) host.placed = false;
    this.layoutDirty = false;
  }

  updateLayout(dt, motion) {
    if (this.layoutDirty) this.rebuildOrder();
    computeLayout(this.activeHosts);
    const omegaU = TAU / MOTION.universePeriod;
    const offsets = [];
    for (const host of this.activeHosts) {
      if (!host.placed) {
        host.ax.x = host.anchorTarget.x;
        host.ay.x = host.anchorTarget.y;
        host.ax.v = host.ay.v = 0;
        host.placed = true;
      } else {
        springStep(host.ax, host.anchorTarget.x, MOTION.layoutOmega, dt);
        springStep(host.ay, host.anchorTarget.y, MOTION.layoutOmega, dt);
      }
      offsets.length = 0;
      for (const ent of host.sessions) {
        if (!ent.placed) {
          ent.sx.x = ent.target.x;
          ent.sy.x = ent.target.y;
          ent.sx.v = ent.sy.v = 0;
          ent.placed = true;
        } else {
          springStep(ent.sx, ent.target.x, MOTION.layoutOmega, dt);
          springStep(ent.sy, ent.target.y, MOTION.layoutOmega, dt);
        }
        offsets.push(Math.hypot(ent.sx.x, ent.sy.x));
      }
      // Cluster spin stays slow enough that every star keeps revolving CCW around the centre.
      const limit = maxClusterSpin(Math.hypot(host.ax.x, host.ay.x), offsets);
      host.rho = Math.min(limit, damp(host.rho, Math.min(host.rhoBase, limit), 0.4, dt));
      host.spin += host.rho * omegaU * dt * motion;
    }
  }

  computeWorldPositions() {
    const cu = Math.cos(this.rotation);
    const su = Math.sin(this.rotation);
    for (const host of this.activeHosts) {
      host.wx = host.ax.x * cu - host.ay.x * su;
      host.wy = host.ax.x * su + host.ay.x * cu;
      const th = this.rotation + host.spin;
      const c = Math.cos(th);
      const s = Math.sin(th);
      for (const ent of host.sessions) {
        ent.world.x = host.wx + ent.sx.x * c - ent.sy.x * s;
        ent.world.y = host.wy + ent.sx.x * s + ent.sy.x * c;
        ent.world.z = ent.z;
        ent.frameAngle = th;
      }
    }
  }

  update(dt) {
    if (!(dt > 0)) return;
    const motion = this.reducedMotion ? MOTION.reducedFactor : 1;
    this.time += dt;
    this.rotation += (TAU / MOTION.universePeriod) * dt * motion;
    for (const ent of this.sessions.values()) {
      if (ent.host.hue !== ent.colorHue) this.refreshColor(ent);
      this.updateLife(ent, dt);
      if (ent.nova) this.updateNova(ent, dt);
      this.updateKinetics(ent, dt);
      this.updatePlanets(ent, dt, motion);
      this.updateExtents(ent, dt);
      ent.highlight = damp(ent.highlight, ent.key === this.highlightKey ? 1 : 0, 9, dt);
    }
    for (const [key, ent] of this.sessions) {
      if (ent.dead) {
        this.sessions.delete(key);
        this.layoutDirty = true;
      }
    }
    this.updateLayout(dt, motion);
    this.computeWorldPositions();
    let n = 0;
    for (const ent of this.sessions.values()) {
      const it = this.fitItems[n] || (this.fitItems[n] = { x: 0, y: 0, z: 0, ext: 0, core: 3, padX: 0, padY: 0 });
      it.core = 2.9 + 0.8 * ent.weights.waiting;
      it.x = ent.world.x;
      it.y = ent.world.y;
      it.z = ent.world.z;
      it.ext = ent.fitExtent;
      it.padX = this.labelPad.x;
      it.padY = this.labelPad.y;
      n++;
    }
    this.camera.update(dt, this.fitItems, n);
  }

  // -------------------------------------------------------------------------------------------
  // Scene building

  starBasis(ent, theta = ent.frameAngle, basis = this.camera.basis) {
    // Rows that map a vector in the star's co-rotating frame to view x / y / z: Rz(-θ)·camera axis.
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    const { xc, yc, zc } = basis;
    ent.ax[0] = xc[0] * c + xc[1] * s;
    ent.ax[1] = -xc[0] * s + xc[1] * c;
    ent.ax[2] = xc[2];
    ent.ay[0] = yc[0] * c + yc[1] * s;
    ent.ay[1] = -yc[0] * s + yc[1] * c;
    ent.ay[2] = yc[2];
    ent.az[0] = zc[0] * c + zc[1] * s;
    ent.az[1] = -zc[0] * s + zc[1] * c;
    ent.az[2] = zc[2];
  }

  buildScene(dt = 0) {
    const scene = this.scene;
    const cam = this.camera;
    scene.time = this.time;
    scene.dt = clamp(dt, 0, 0.1);
    scene.viewport.width = this.viewport.width;
    scene.viewport.height = this.viewport.height;
    scene.viewport.dpr = this.viewport.dpr;
    const c = cam.project(0, 0, 0, this.tmpP);
    scene.center.x = c.x;
    scene.center.y = c.y;
    scene.rotation = this.rotation;
    scene.parallax.x = cam.parallax.x;
    scene.parallax.y = cam.parallax.y;
    scene.zoom = cam.viewZoom;
    scene.reducedMotion = this.reducedMotion;
    scene.stars.length = 0;
    scene.planets.length = 0;
    scene.orbits.length = 0;
    let flash = 0;
    let dMin = Infinity;
    let dMax = -Infinity;
    for (const ent of this.sessions.values()) {
      if (!this.buildStar(ent, dt)) continue;
      scene.stars.push(ent.star);
      dMin = Math.min(dMin, ent.depthRaw);
      dMax = Math.max(dMax, ent.depthRaw);
      if (ent.nova) flash = Math.max(flash, ent.nova.burst);
    }
    scene.stars.sort((a, b) => b._depthRaw - a._depthRaw);
    const range = Math.max(dMax - dMin, 6);
    for (const star of scene.stars) star.depth = clamp01((star._depthRaw - dMin) / range);
    scene.flash = this.reducedMotion ? 0 : clamp01(flash * 0.6);
    scene.hostColors.length = 0;
    for (const host of this.activeHosts) {
      if (scene.hostColors.length >= LIMITS.hostColors) break;
      scene.hostColors.push(host.linear);
    }
    if (scene.stars.length > LIMITS.stars) scene.stars.length = LIMITS.stars;
    return scene;
  }

  buildStar(ent, dt) {
    const sc = ent.screen;
    if (!ent.placed || ent.dead) {
      sc.visible = false;
      return false;
    }
    const cam = this.camera;
    const P = cam.project(ent.world.x, ent.world.y, ent.world.z, this.tmpP);
    const baseR = cam.starPixels(P.scale);
    const star = ent.star;
    star.x = P.x;
    star.y = P.y;
    star._depthRaw = P.depth;
    ent.depthRaw = P.depth;
    star.baseRadius = baseR;
    star.radius = baseR * ent.coreR;
    star.color = ent.color;
    star.hue = ent.hue;
    star.variant = ent.variant;
    star.brightness = ent.brightness;
    star.idle = clamp01(ent.weights.idle);
    star.working = clamp01(ent.weights.working);
    star.waiting = clamp01(ent.weights.waiting);
    star.pulse = clamp01(ent.pulse);
    star.emission = clamp(ent.emission, 0, 1.5);
    star.spin = ent.spin;
    // Accretion disk: tilted away from the camera by the elevation complement plus a seeded
    // inclination, rolled by a seeded angle, both wobbling very slowly. Near half = "down" after
    // rotating by diskAngle, i.e. screen direction (sin a, cos a).
    const t = this.time;
    const tiltAngle = Math.PI / 2 - cam.elevation + ent.diskIncl + 0.05 * Math.sin(t * 0.07 + ent.diskPhase);
    star.diskTilt = clamp(1 - Math.cos(tiltAngle), 0, 0.9);
    star.diskAngle = ent.diskRoll + 0.06 * Math.sin(t * 0.05 + ent.diskPhase * 1.7);
    star.nova = ent.nova;
    star.highlight = clamp01(ent.highlight);

    this.starBasis(ent);
    const burst = ent.nova ? ent.nova.burst : 0;
    const lightIntensity = clamp(ent.emission + burst, 0, 2);
    const orbitStride = this.quality >= 0.45 ? 1 : 2;
    star.blobs.length = 0;
    const scene = this.scene;
    const ax = ent.ax;
    const ay = ent.ay;
    const az = ent.az;
    for (const p of ent.planets) {
      const l = p.local;
      const vx = l[0] * ax[0] + l[1] * ax[1] + l[2] * ax[2];
      const vy = l[0] * ay[0] + l[1] * ay[1] + l[2] * ay[2];
      const vz = l[0] * az[0] + l[1] * az[1] + l[2] * az[2];
      const sx = star.x + vx * baseR;
      const sy = star.y - vy * baseR;
      const alpha = clamp01(p.alpha * ent.fade);
      if (alpha > 0.004) {
        const pr = p.render;
        pr.x = sx;
        pr.y = sy;
        pr.radius = Math.max(1.6, p.radius * baseR);
        pr.zOrder = -Math.tanh(vz / 0.45);
        const len = Math.hypot(vx, vy, vz) || 1;
        pr.lightDir[0] = -vx / len;
        pr.lightDir[1] = -vy / len;
        pr.lightDir[2] = -vz / len;
        pr.lightColor = ent.lightColor;
        pr.lightIntensity = lightIntensity;
        pr.alpha = alpha;
        pr.color = p.color;
        pr.variant = p.variant;
        this.buildTrail(ent, p, pr, baseR);
        scene.planets.push(pr);
        if (p.state === 'orbit' && dt > 0) {
          // Live measurement of the on-screen angular direction around the star (y flipped).
          const ox = vx;
          const oy = vy;
          if (p.hasPrev) {
            const cross = p.prevOx * oy - p.prevOy * ox;
            const norm = Math.hypot(p.prevOx, p.prevOy) * Math.hypot(ox, oy);
            if (norm > 1e-9 && Math.abs(cross) > 1e-9) p.lastCross = cross / norm;
          }
          p.prevOx = ox;
          p.prevOy = oy;
          p.hasPrev = true;
        } else if (p.state !== 'orbit') {
          p.hasPrev = false;
        }
      }
      const orbitAlpha = p.orbitAlpha * ent.fade;
      if (orbitAlpha > 0.004) {
        const o = p.orbitRender;
        const src = p.orbitLocal;
        const pts = o.points;
        let k = 0;
        for (let i = 0; i < LIMITS.orbitPoints; i += orbitStride) {
          const j = i * 3;
          const x = src[j];
          const y = src[j + 1];
          const z = src[j + 2];
          const ox = x * ax[0] + y * ax[1] + z * ax[2];
          const oy = x * ay[0] + y * ay[1] + z * ay[2];
          const oz = x * az[0] + y * az[1] + z * az[2];
          pts[k * 3] = star.x + ox * baseR;
          pts[k * 3 + 1] = star.y - oy * baseR;
          pts[k * 3 + 2] = clamp(oz / 0.35, -1, 1);
          k++;
        }
        o.count = k;
        o.alpha = clamp01(0.17 * orbitAlpha * (1 + 0.8 * ent.highlight));
        scene.orbits.push(o);
      }
      if (p.blobRadius > 0.004) {
        const b = p.blob;
        b.x = sx;
        b.y = sy;
        b.radius = p.blobRadius * baseR * Math.min(1, ent.fade * 1.5);
        b.blend = clamp01(p.blend);
        b.color = ent.color;
        if (b.radius > 0.2) star.blobs.push(b);
      }
    }
    if (star.blobs.length > LIMITS.blobsPerStar) {
      star.blobs.sort((a, b) => b.radius - a.radius);
      star.blobs.length = LIMITS.blobsPerStar;
    }
    sc.x = star.x;
    sc.y = star.y;
    sc.baseR = baseR;
    sc.r = star.radius;
    sc.halo = Math.max(star.radius * 1.25, baseR * (1.45 + 1.1 * star.working + 0.45 * star.waiting));
    sc.alpha = ent.fade;
    sc.visible = true;
    return true;
  }

  buildTrail(ent, p, pr, baseR) {
    const trail = pr.trail;
    const N = LIMITS.trailPoints;
    const ax = ent.ax;
    const ay = ent.ay;
    const sx0 = ent.star.x;
    const sy0 = ent.star.y;
    trail[0] = pr.x;
    trail[1] = pr.y;
    let count = 1;
    let j = 0;
    const H = HISTORY;
    const head = p.histHead;
    const span = MOTION.trailSeconds;
    for (let k = 1; k < N && p.histCount > 1; k++) {
      const tk = this.time - (span * k) / (N - 1);
      while (j + 1 < p.histCount && p.histT[(head - j - 1 + H) % H] >= tk) j++;
      if (j + 1 >= p.histCount) break;
      const ia = (head - j + H) % H;
      const ib = (head - j - 1 + H) % H;
      const ta = p.histT[ia];
      const tb = p.histT[ib];
      const f = ta - tb > 1e-9 ? clamp01((ta - tk) / (ta - tb)) : 0;
      const x = lerp(p.hist[ia * 3], p.hist[ib * 3], f);
      const y = lerp(p.hist[ia * 3 + 1], p.hist[ib * 3 + 1], f);
      const z = lerp(p.hist[ia * 3 + 2], p.hist[ib * 3 + 2], f);
      trail[count * 2] = sx0 + (x * ax[0] + y * ax[1] + z * ax[2]) * baseR;
      trail[count * 2 + 1] = sy0 - (x * ay[0] + y * ay[1] + z * ay[2]) * baseR;
      count++;
    }
    pr.trailCount = count;
  }

  // -------------------------------------------------------------------------------------------
  // Queries for HUD, input and tests

  /** Star key under a screen point (CSS px) or null. */
  pick(x, y) {
    let best = null;
    let bestScore = Infinity;
    for (const ent of this.sessions.values()) {
      const sc = ent.screen;
      if (!sc.visible || ent.life === 'dissolving') continue;
      const reach = Math.max(sc.r * 1.3, sc.baseR * 1.35, 14);
      const d = Math.hypot(x - sc.x, y - sc.y);
      if (d < reach && d / reach < bestScore) {
        bestScore = d / reach;
        best = ent.key;
      }
    }
    return best;
  }

  /** Label/HUD friendly status: the supernova sequence wins over the queued server status. */
  displayStatus(ent) {
    return ent.nova ? 'supernova' : ent.status;
  }

  counts() {
    let planets = 0;
    let blobs = 0;
    for (const ent of this.sessions.values()) {
      for (const p of ent.planets) {
        if (p.alpha > 0.004) planets++;
        if (p.blobRadius > 0.004) blobs++;
      }
    }
    return { sessions: this.sessions.size, hosts: this.activeHosts.length, planets, blobs };
  }

  /**
   * Automated counter-clockwise check of every orbit: analytic worst-case facing, numerical
   * projected signed area + angular direction for the live camera and for a sweep of universal
   * rotation angles at both parallax elevation extremes, plus the measured live motion.
   */
  checkOrbitsCCW({ sweep = 24, selfTest = 300 } = {}) {
    const failures = [];
    let checked = 0;
    let minFacing = Infinity;
    let minArea = Infinity;
    const elevations = [CAMERA.elevation - CAMERA.parallaxElevation, CAMERA.elevation + CAMERA.parallaxElevation];
    const ax = [0, 0, 0];
    const ay = [0, 0, 0];
    const sweepCheck = (orbit, key) => {
      for (const el of elevations) {
        const se = Math.sin(el);
        const ce = Math.cos(el);
        for (let k = 0; k < sweep; k++) {
          const th = (TAU * k) / sweep;
          const c = Math.cos(th);
          const s = Math.sin(th);
          // camera axes for azimuth 0: x = (1,0,0), y = (0, sin e, cos e), rotated by Rz(-θ)
          ax[0] = c;
          ax[1] = -s;
          ax[2] = 0;
          ay[0] = se * s;
          ay[1] = se * c;
          ay[2] = ce;
          const r = checkOrbitProjection(orbit, ax, ay, 72);
          if (!r.ok) {
            failures.push({ key, reason: 'sweep', theta: th, elevation: el, area: r.area, minCross: r.minCross });
            return;
          }
        }
      }
    };
    for (const ent of this.sessions.values()) {
      this.starBasis(ent);
      for (const p of ent.planets) {
        checked++;
        const facing = orbitMinFacing(p.orbit, elevations[0]);
        minFacing = Math.min(minFacing, facing);
        if (facing < ORBIT_LIMITS.minFacing) failures.push({ key: p.key, reason: 'facing', facing });
        const live = checkOrbitProjection(p.orbit, ent.ax, ent.ay);
        minArea = Math.min(minArea, live.area);
        if (!live.ok) failures.push({ key: p.key, reason: 'projection', area: live.area, minCross: live.minCross });
        sweepCheck(p.orbit, p.key);
        if (p.state === 'orbit' && p.lastCross !== null && p.lastCross <= 0) {
          failures.push({ key: p.key, reason: 'motion', cross: p.lastCross });
        }
      }
    }
    let selfTested = 0;
    for (let i = 0; i < selfTest; i++) {
      const orbit = randomOrbit(Math.random);
      selfTested++;
      const facing = orbitMinFacing(orbit, elevations[0]);
      minFacing = Math.min(minFacing, facing);
      if (facing < ORBIT_LIMITS.minFacing) failures.push({ key: `selftest#${i}`, reason: 'facing', facing });
      sweepCheck(orbit, `selftest#${i}`);
    }
    return {
      ok: failures.length === 0,
      checked,
      selfTested,
      minFacing: Number(minFacing.toFixed(4)),
      minLiveArea: Number.isFinite(minArea) ? Number(minArea.toFixed(3)) : null,
      failures: failures.slice(0, 20),
    };
  }

  /**
   * Numerical check of the universal rotation: every star must move counter-clockwise around the
   * projected hidden centre, both under the pure universal rotation and the combined motion
   * (universal rotation + cluster spin); cluster spin alone must be CCW around the anchor.
   */
  checkRotationCCW(delta = 0.02) {
    const cam = this.camera;
    const failures = [];
    let checked = 0;
    const P = { x: 0, y: 0, depth: 0, scale: 0 };
    const Q = { x: 0, y: 0, depth: 0, scale: 0 };
    const C = { x: 0, y: 0, depth: 0, scale: 0 };
    const A = { x: 0, y: 0, depth: 0, scale: 0 };
    const worldAt = (host, ent, rot, spin, out) => {
      const cu = Math.cos(rot);
      const su = Math.sin(rot);
      const wx = host.ax.x * cu - host.ay.x * su;
      const wy = host.ax.x * su + host.ay.x * cu;
      const th = rot + spin;
      const c = Math.cos(th);
      const s = Math.sin(th);
      cam.project(wx + ent.sx.x * c - ent.sy.x * s, wy + ent.sx.x * s + ent.sy.x * c, ent.z, out);
      return out;
    };
    const cross = (c, a, b) => (a.x - c.x) * -(b.y - c.y) - -(a.y - c.y) * (b.x - c.x);
    for (const host of this.activeHosts) {
      for (const ent of host.sessions) {
        checked++;
        cam.project(0, 0, ent.z, C);
        worldAt(host, ent, this.rotation, host.spin, P);
        worldAt(host, ent, this.rotation + delta, host.spin, Q);
        const universal = cross(C, P, Q);
        worldAt(host, ent, this.rotation + delta, host.spin + host.rho * delta, Q);
        const combined = cross(C, P, Q);
        const cu = Math.cos(this.rotation);
        const su = Math.sin(this.rotation);
        cam.project(host.ax.x * cu - host.ay.x * su, host.ax.x * su + host.ay.x * cu, ent.z, A);
        worldAt(host, ent, this.rotation, host.spin + delta, Q);
        const cluster = Math.hypot(ent.sx.x, ent.sy.x) > 1e-6 ? cross(A, P, Q) : 1;
        if (!(universal > 0) || !(combined > 0) || !(cluster > 0)) {
          failures.push({ key: ent.key, universal, combined, cluster });
        }
      }
    }
    return { ok: failures.length === 0, checked, rotation: this.rotation, failures: failures.slice(0, 20) };
  }
}
