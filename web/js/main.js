// Agent Universe – entry point and main loop.
//
// Data flow: source (NetSource over WebSocket, or DemoSource) → state messages → World (diffing,
// simulation) + Hud (panels, ticker) → per frame: World.update → World.buildScene → renderer
// (WebGL2 from ./gfx/renderer.js, Canvas2D fallback) and Hud.update (labels, card).

import { validateScene } from './scene.js';
import { World } from './world.js';
import { Hud } from './hud.js';
import { resolveServer, NetSource, storageGet, storageSet } from './net.js';
import { DemoSource } from './demo.js';
import { createRenderer as createFallbackRenderer } from './fallback-renderer.js';
import { installHooks, DebugOverlay } from './debug.js';
import { mulberry32 } from './util.js';

const params = new URLSearchParams(window.location.search);
const seedText = params.get('seed');
const SEED = seedText !== null && seedText.trim() !== '' && Number.isFinite(Number(seedText)) ? Number(seedText) >>> 0 : null;

const app = {
  debug: params.get('debug') === '1',
  forceFallback: params.get('renderer') === 'fallback',
  seed: SEED,
  demo: params.get('demo') === '1',
  canvas: null,
  world: null,
  hud: null,
  renderer: null,
  rendererKind: 'none',
  rendererError: null,
  pendingFallback: null,
  source: null,
  endpoint: null,
  lastState: null,
  simTime: 0,
  frozen: false,
  lastFrame: 0,
  size: { w: 1, h: 1, dpr: 1 },
  quality: { level: 1, ema: 16.7, last: 0 },
  frameMs: 0,
  overlay: null,
  lastValidate: 0,
  netState: '',
};

export function worldRandom() {
  return app.seed !== null ? mulberry32(app.seed ^ 0x51ed5eed) : Math.random;
}

function serverNow() {
  return app.source && typeof app.source.serverNow === 'function' ? app.source.serverNow() : Date.now();
}

function handleMessage(msg, info = {}) {
  if (!msg || msg.type !== 'state') return;
  app.lastState = msg;
  app.world.applyMessage(msg, info);
  app.hud.onMessage(msg, info, serverNow());
}

// ---------------------------------------------------------------------------------------------
// Sources

function onNetStatus(status) {
  const previous = app.netState;
  app.netState = status.state;
  app.hud.setSource(status);
  if (status.state === 'live' && previous !== 'live') {
    app.hud.addLocalEvent(`Connected to ${status.label}`, serverNow());
  } else if (status.state === 'retry' && previous === 'live') {
    app.hud.addLocalEvent('Connection lost', serverNow());
  }
}

function stopSource() {
  if (app.source) app.source.stop();
  app.source = null;
  app.netState = '';
}

function startSource() {
  stopSource();
  const endpoint = app.endpoint && !app.endpoint.error ? app.endpoint : null;
  if (app.demo) {
    const demo = new DemoSource({ seed: app.seed ?? undefined, onMessage: handleMessage, onStatus: (s) => app.hud.setSource(s) });
    app.source = demo;
    app.hud.setSource(demo.status(), endpoint);
    demo.start(app.simTime);
  } else if (endpoint) {
    const net = new NetSource(endpoint, { onMessage: handleMessage, onStatus: onNetStatus });
    app.source = net;
    app.hud.setSource(net.status(), endpoint);
    net.start();
  } else {
    app.hud.setSource({ kind: 'none', state: 'none' }, null);
  }
}

function toggleDemo(force) {
  const next = typeof force === 'boolean' ? force : !app.demo;
  if (next === app.demo && app.source) return;
  app.demo = next;
  app.frozen = false;
  app.world.dissolveAll();
  app.hud.reset();
  startSource();
  try {
    const url = new URL(window.location.href);
    if (next) url.searchParams.set('demo', '1');
    else url.searchParams.delete('demo');
    window.history.replaceState(null, '', url);
  } catch {
    /* ignore (file://, sandboxed) */
  }
  app.hud.toast(next ? 'Demo active · press D for live data' : 'Live data · press D for the demo');
}

// ---------------------------------------------------------------------------------------------
// Renderer

function replaceCanvas() {
  const fresh = app.canvas.cloneNode(false);
  app.canvas.replaceWith(fresh);
  app.canvas = fresh;
}

function applyRendererSize() {
  if (app.renderer) app.renderer.resize(app.size.w, app.size.h, app.size.dpr);
}

function useFallback(error) {
  if (app.renderer && app.rendererKind !== 'canvas2d') {
    try {
      app.renderer.dispose();
    } catch {
      /* ignore */
    }
  }
  // A canvas that ever held a WebGL context cannot hand out a 2D context: start fresh.
  if (error || app.rendererKind === 'webgl') replaceCanvas();
  app.renderer = createFallbackRenderer(app.canvas, { onError: (e) => console.error('[agent-universe] Canvas 2D error', e) });
  app.rendererKind = 'canvas2d';
  app.rendererError = error || null;
  applyRendererSize();
  app.renderer.setQuality(app.quality.level);
  if (error) {
    const detail = error && (error.code || error.message) ? String(error.code || error.message) : '';
    app.hud.showNotice('Simplified rendering active – WebGL2 is not available or the renderer could not start.', detail);
  }
}

async function setupRenderer() {
  if (app.forceFallback) {
    useFallback(null);
    return;
  }
  try {
    const mod = await import('./gfx/renderer.js');
    if (!mod || typeof mod.createRenderer !== 'function') throw new Error('gfx/renderer.js does not export createRenderer');
    app.renderer = mod.createRenderer(app.canvas, {
      onError: (error) => {
        app.pendingFallback = error || new Error('WebGL renderer error');
      },
    });
    app.rendererKind = 'webgl';
    applyRendererSize();
    app.renderer.setQuality(app.quality.level);
  } catch (error) {
    console.warn('[agent-universe] WebGL renderer not available, using Canvas 2D:', error);
    useFallback(error);
  }
}

// ---------------------------------------------------------------------------------------------
// Layout, input

function resize() {
  const w = Math.max(1, window.innerWidth);
  const h = Math.max(1, window.innerHeight);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (w === app.size.w && h === app.size.h && dpr === app.size.dpr && app.renderer) return;
  app.size = { w, h, dpr };
  app.world.setViewport(w, h, dpr);
  app.hud.setViewport(w, h);
  const { insets, labelPad } = app.hud.insets();
  app.world.setInsets(insets, labelPad);
  applyRendererSize();
}

function isUi(target) {
  return !!(target && target.closest && target.closest('.label, .panel, .card, .empty-inner, .notice, button, a, pre'));
}

function bindInput() {
  window.addEventListener('resize', resize);
  const pointers = new Map();
  let pinch = 0;
  window.addEventListener('pointermove', (event) => {
    const { w, h } = app.size;
    if (event.pointerType === 'mouse') app.world.camera.setPointer((event.clientX / w) * 2 - 1, (event.clientY / h) * 2 - 1);
    if (pointers.has(event.pointerId)) {
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (pinch > 0 && dist > 0) app.world.camera.zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, dist / pinch);
        pinch = dist;
      }
    }
    if (event.pointerType === 'mouse' && !isUi(event.target)) app.hud.setHover(app.world.pick(event.clientX, event.clientY));
    const overStar = !isUi(event.target) && app.hud.hoverKey;
    document.body.classList.toggle('is-pointing', !!overStar);
  });
  document.addEventListener('pointerleave', () => {
    app.world.camera.setPointer(0, 0);
    app.hud.setHover(null);
  });
  app.canvasHost.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'touch') {
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      pinch = 0;
    }
  });
  const release = (event) => {
    pointers.delete(event.pointerId);
    pinch = 0;
  };
  window.addEventListener('pointerup', release);
  window.addEventListener('pointercancel', release);
  window.addEventListener('click', (event) => {
    if (isUi(event.target)) return;
    const key = app.world.pick(event.clientX, event.clientY);
    if (key) app.hud.select(key);
    else app.hud.clearSelection();
  });
  window.addEventListener(
    'wheel',
    (event) => {
      if (isUi(event.target)) return;
      event.preventDefault();
      const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
      app.world.camera.zoomAt(event.clientX, event.clientY, Math.exp(-Math.max(-400, Math.min(400, delta)) * 0.0016));
    },
    { passive: false },
  );
  window.addEventListener('dblclick', (event) => {
    if (isUi(event.target)) return;
    app.world.camera.resetView();
  });
  window.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const tag = event.target && event.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    switch (event.key) {
      case 'h':
      case 'H':
        app.hud.setVisible(!app.hud.visible);
        break;
      case 'f':
      case 'F':
        if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
        else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => {});
        break;
      case 'd':
      case 'D':
        toggleDemo();
        break;
      case 'r':
      case 'R':
        app.world.camera.resetView();
        app.hud.toast('Camera reset');
        break;
      case 'Escape':
        app.hud.clearSelection();
        break;
      default:
        return;
    }
    event.preventDefault();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && app.source && app.source.retryNow) app.source.retryNow();
  });
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const applyReduced = () => {
    app.world.reducedMotion = reduced.matches;
  };
  if (reduced.addEventListener) reduced.addEventListener('change', applyReduced);
}

// ---------------------------------------------------------------------------------------------
// Frame

function adaptQuality(realDt, now) {
  const q = app.quality;
  if (realDt <= 0 || realDt > 0.25 || document.visibilityState !== 'visible' || app.frozen) return;
  q.ema = q.ema * 0.94 + realDt * 1000 * 0.06;
  if (now - q.last < 1500) return;
  q.last = now;
  let level = q.level;
  if (q.ema > 24) level = Math.max(0, level - 0.15);
  else if (q.ema < 17.8) level = Math.min(1, level + 0.05);
  if (Math.abs(level - q.level) > 1e-3) {
    q.level = level;
    app.world.quality = level;
    if (app.renderer) app.renderer.setQuality(level);
  }
}

function frame(nowMs) {
  window.requestAnimationFrame(frame);
  const realDt = app.lastFrame ? (nowMs - app.lastFrame) / 1000 : 1 / 60;
  app.lastFrame = nowMs;
  const dt = Math.min(Math.max(realDt, 0), 0.1);
  if ((window.devicePixelRatio || 1) !== app.size.dpr && Math.min(window.devicePixelRatio || 1, 2) !== app.size.dpr) resize();
  if (app.pendingFallback) {
    const error = app.pendingFallback;
    app.pendingFallback = null;
    useFallback(error);
  }
  const start = performance.now();
  if (!app.frozen) {
    app.simTime += dt;
    if (app.source && app.source.kind === 'demo') app.source.advance(app.simTime);
    app.world.update(dt);
  }
  app.world.setHighlight(app.hud.activeKey());
  const scene = app.world.buildScene(app.frozen ? 0 : dt);
  if (app.renderer) {
    try {
      app.renderer.render(scene);
    } catch (error) {
      if (app.rendererKind === 'webgl') app.pendingFallback = error;
      else if (!app.renderErrorLogged) {
        app.renderErrorLogged = true;
        console.error('[agent-universe] render error', error);
      }
    }
  }
  app.hud.update(app.world, serverNow(), nowMs / 1000);
  app.frameMs = app.frameMs * 0.9 + (performance.now() - start) * 0.1;
  adaptQuality(realDt, nowMs);
  if (app.overlay) app.overlay.update(nowMs, scene);
  if (app.debug && nowMs - app.lastValidate > 2000) {
    app.lastValidate = nowMs;
    const problems = validateScene(scene);
    if (problems.length) console.warn('[agent-universe] validateScene:', problems.slice(0, 8));
  }
}

// ---------------------------------------------------------------------------------------------
// Boot

async function boot() {
  const bootNotice = document.getElementById('boot');
  if (bootNotice) bootNotice.remove();
  document.documentElement.classList.add('js');
  app.canvas = document.getElementById('universe');
  app.canvasHost = document.body;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  app.world = new World({ random: worldRandom(), reducedMotion: reduced });
  app.hud = new Hud({ onDemo: () => toggleDemo(true) });
  app.endpoint = resolveServer(window.location);
  resize();
  bindInput();
  await setupRenderer();
  resize();
  installHooks(app, { handleMessage, serverNow, toggleDemo, worldRandom });
  if (app.debug) app.overlay = new DebugOverlay(app);
  if (app.endpoint && app.endpoint.error) app.hud.showNotice(`Invalid server address "${app.endpoint.raw}" – expected host:port or a URL.`);
  startSource();
  if (!storageGet('au.keysHint')) {
    storageSet('au.keysHint', '1');
    setTimeout(() => app.hud.toast('Keys: H HUD · F fullscreen · D demo · R camera'), 1800);
  }
  window.requestAnimationFrame(frame);
}

boot().catch((error) => {
  console.error('[agent-universe] startup failed', error);
  const box = document.getElementById('fatal');
  if (box) {
    box.hidden = false;
    box.lastElementChild.textContent = String((error && error.message) || error);
  }
});
