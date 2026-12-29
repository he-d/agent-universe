// Agent Universe – test hooks (window.__AU__) and the ?debug=1 performance overlay.

import { validateScene } from './scene.js';
import { LocalModel } from './demo.js';
import { mulberry32 } from './util.js';

function round(value, digits = 2) {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : value;
}

/** JSON-friendly copy of a scene (typed arrays become short plain arrays). */
export function summarizeScene(scene) {
  return {
    time: round(scene.time, 3),
    dt: round(scene.dt, 4),
    viewport: { ...scene.viewport },
    center: { x: round(scene.center.x), y: round(scene.center.y) },
    rotation: round(scene.rotation, 5),
    parallax: { x: round(scene.parallax.x, 3), y: round(scene.parallax.y, 3) },
    zoom: round(scene.zoom, 3),
    flash: round(scene.flash, 3),
    reducedMotion: scene.reducedMotion,
    hostColors: scene.hostColors.map((c) => c.map((v) => round(v, 3))),
    stars: scene.stars.map((s) => ({
      key: s.key,
      x: round(s.x),
      y: round(s.y),
      depth: round(s.depth, 3),
      baseRadius: round(s.baseRadius),
      radius: round(s.radius),
      hue: round(s.hue, 1),
      variant: round(s.variant, 3),
      brightness: round(s.brightness, 3),
      idle: round(s.idle, 3),
      working: round(s.working, 3),
      waiting: round(s.waiting, 3),
      pulse: round(s.pulse, 3),
      emission: round(s.emission, 3),
      spin: round(s.spin, 3),
      diskTilt: round(s.diskTilt, 3),
      diskAngle: round(s.diskAngle, 3),
      highlight: round(s.highlight, 3),
      nova: s.nova ? { phase: s.nova.phase, t: round(s.nova.t, 3), elapsed: round(s.nova.elapsed, 3), burst: round(s.nova.burst, 3), void: round(s.nova.void, 3) } : null,
      blobs: s.blobs.map((b) => ({ x: round(b.x), y: round(b.y), radius: round(b.radius), blend: round(b.blend, 3) })),
    })),
    planets: scene.planets.map((p) => ({
      key: p.key,
      starKey: p.starKey,
      x: round(p.x),
      y: round(p.y),
      radius: round(p.radius),
      zOrder: round(p.zOrder, 3),
      alpha: round(p.alpha, 3),
      lightIntensity: round(p.lightIntensity, 3),
      lightDir: p.lightDir.map((v) => round(v, 3)),
      trailCount: p.trailCount,
    })),
    orbits: scene.orbits.map((o) => ({ key: o.key, starKey: o.starKey, count: o.count, alpha: round(o.alpha, 3) })),
  };
}

export function installHooks(app, { handleMessage, serverNow, toggleDemo, worldRandom }) {
  const currentSession = (hostId, sessionId) =>
    (app.lastState && app.lastState.sessions.find((s) => s.hostId === hostId && s.sessionId === sessionId)) || null;

  const applyUpdate = (update) => {
    if (app.source && app.source.kind === 'demo') return app.source.apply(update);
    const model = new LocalModel({ now: serverNow });
    model.importState(app.lastState || { rev: 0, hosts: [], sessions: [] });
    const ok = model.ingest(update);
    if (ok) handleMessage(model.message(true), { snapshot: false });
    return ok;
  };

  const api = {
    get world() {
      return app.world;
    },
    get hud() {
      return app.hud;
    },
    get app() {
      return app;
    },
    /** JSON-friendly scene summary; scene(true) returns the live Scene object. */
    scene(raw = false) {
      return raw ? app.world.scene : summarizeScene(app.world.scene);
    },
    state() {
      return app.lastState;
    },
    inject(message, info = {}) {
      handleMessage(message, { snapshot: !!info.snapshot });
      return true;
    },
    ingest(update) {
      return applyUpdate(update);
    },
    setStatus(hostId, sessionId, status) {
      return applyUpdate({ hostId, sessionId, status });
    },
    nova(hostId, sessionId) {
      return applyUpdate({ hostId, sessionId, status: 'supernova' });
    },
    setAgents(hostId, sessionId, n) {
      const current = currentSession(hostId, sessionId);
      return applyUpdate({ hostId, sessionId, status: current ? current.status : 'working', subAgentCount: n });
    },
    /**
     * Deterministic frame: rebuild the world from the current source (the demo restarts from its
     * seed; live data replays the latest state as a snapshot), simulate `seconds` in fixed 1/60 s
     * steps and hold that frame. freeze(null) resumes.
     */
    freeze(seconds) {
      if (seconds === null || seconds === undefined || seconds === false) {
        app.frozen = false;
        return { frozen: false };
      }
      const target = Math.max(0, Number(seconds) || 0);
      const step = 1 / 60;
      const snapshot = app.lastState;
      app.frozen = true;
      app.world.reset({ random: app.seed !== null ? worldRandom() : mulberry32(0xf2ee2e) });
      app.hud.reset();
      app.simTime = 0;
      const demo = app.source && app.source.kind === 'demo';
      if (demo) app.source.start(0);
      else if (snapshot) handleMessage(snapshot, { snapshot: true });
      const steps = Math.round(target / step);
      for (let i = 1; i <= steps; i++) {
        app.simTime = i * step;
        if (demo) app.source.advance(app.simTime);
        app.world.update(step);
      }
      app.world.buildScene(0);
      return { frozen: true, time: Number(app.world.time.toFixed(3)), ...app.world.counts() };
    },
    unfreeze() {
      app.frozen = false;
      return { frozen: false };
    },
    checkOrbitsCCW(options) {
      return app.world.checkOrbitsCCW(options);
    },
    checkRotationCCW() {
      return app.world.checkRotationCCW();
    },
    validate() {
      return validateScene(app.world.scene);
    },
    counts() {
      return { ...app.world.counts(), renderer: app.rendererKind, quality: app.quality.level, frozen: app.frozen };
    },
    labels() {
      return [...app.hud.labels.values()].map((l) => ({ key: l.key, x: l.x, y: l.y, w: l.w, h: l.h, opacity: l.opacity, status: l.status, cand: l.cand }));
    },
    renderer() {
      return { kind: app.rendererKind, error: app.rendererError ? String(app.rendererError.message || app.rendererError) : null, stats: app.renderer ? app.renderer.stats() : null };
    },
    toggleDemo(force) {
      toggleDemo(force);
      return app.demo;
    },
    pauseDemo(value = true) {
      if (app.source && app.source.kind === 'demo') app.source.pause(value);
      return !!value;
    },
  };
  Object.defineProperty(window, '__AU__', { value: api, configurable: true });
  return api;
}

export class DebugOverlay {
  constructor(app) {
    this.app = app;
    this.node = document.getElementById('debug');
    if (this.node) this.node.hidden = false;
    this.frames = 0;
    this.last = 0;
  }

  update(now, scene) {
    this.frames++;
    if (!this.node || now - this.last < 500) return;
    const fps = (this.frames * 1000) / Math.max(1, now - this.last);
    this.frames = 0;
    this.last = now;
    const app = this.app;
    const stats = app.renderer ? app.renderer.stats() : { renderScale: 0, drawCalls: 0 };
    const counts = app.world.counts();
    this.node.textContent =
      `${fps.toFixed(0)} fps · ${app.frameMs.toFixed(1)} ms · ${app.rendererKind} · Q ${app.quality.level.toFixed(2)} · ` +
      `${(stats.renderScale || 0).toFixed(2)}× · ${stats.drawCalls} draws · ${scene.stars.length}★ ${counts.planets}● ${counts.blobs}◦` +
      (app.frozen ? ' · frozen' : '');
  }
}
