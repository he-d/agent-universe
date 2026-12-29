// Agent Universe – Canvas2D fallback renderer.
//
// Same interface as gfx/renderer.js (see scene.js): createRenderer(canvas, {onError}) →
// {render, resize, setQuality, stats, dispose}. Used when WebGL2 is unavailable, when the WebGL
// renderer fails, or with ?renderer=fallback. It is deliberately simple but keeps the visual
// language: layered rotating starfield and nebula, glowing discs, a dark core with an accretion
// disk while working, expanding rings while waiting, a vertical beam for the gamma-ray burst,
// orbits, lit planets with trails and liquid blobs.

import { linearToSrgb, NOVA_TIMING } from './scene.js';
import { mulberry32 } from './util.js';

const TAU = Math.PI * 2;
const WHITE = [1, 1, 1];

function to8(v) {
  return Math.round(linearToSrgb(Math.min(1, Math.max(0, v))) * 255);
}

function rgb(c, k = 1) {
  return [to8(c[0] * k), to8(c[1] * k), to8(c[2] * k)];
}

function mix(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function rgba(c, a) {
  return `rgba(${c[0]},${c[1]},${c[2]},${Math.min(1, Math.max(0, a)).toFixed(3)})`;
}

export function createRenderer(canvas, options = {}) {
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) {
    const error = new Error('Canvas 2D is not available.');
    error.code = 'NO_CANVAS2D';
    throw error;
  }
  const onError = typeof options.onError === 'function' ? options.onError : () => {};
  let cssW = 1;
  let cssH = 1;
  let dpr = 1;
  let scale = 1;
  let quality = 1;
  let drawCalls = 0;
  let field = [];
  let nebula = null;
  let nebulaKey = '';
  let disposed = false;

  function buildField() {
    const random = mulberry32(0x5eed1234);
    const diag = Math.hypot(cssW, cssH) * 1.25;
    const area = Math.PI * diag * diag;
    const layers = [
      { count: (area / 2600) * (0.4 + 0.6 * quality), size: [0.5, 1.0], alpha: [0.18, 0.55], rot: 0.35, shift: 3 },
      { count: (area / 9000) * (0.5 + 0.5 * quality), size: [0.8, 1.4], alpha: [0.35, 0.8], rot: 0.6, shift: 7 },
      { count: (area / 42000) * (0.6 + 0.4 * quality), size: [1.2, 2.0], alpha: [0.55, 1.0], rot: 0.85, shift: 13 },
    ];
    field = layers.map((layer) => {
      const n = Math.min(4000, Math.round(layer.count));
      const stars = new Float32Array(n * 4);
      for (let i = 0; i < n; i++) {
        stars[i * 4] = Math.sqrt(random()) * diag;
        stars[i * 4 + 1] = random() * TAU;
        stars[i * 4 + 2] = layer.size[0] + (layer.size[1] - layer.size[0]) * random() ** 2;
        stars[i * 4 + 3] = layer.alpha[0] + (layer.alpha[1] - layer.alpha[0]) * random() ** 1.5;
      }
      return { ...layer, n, stars, tint: layers.indexOf(layer) };
    });
  }

  function buildNebula(colors) {
    const size = 256;
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const g = c.getContext('2d');
    const random = mulberry32(0xab12cd);
    g.globalCompositeOperation = 'lighter';
    const base = [
      [0.02, 0.03, 0.09],
      [0.05, 0.02, 0.08],
    ];
    const palette = colors.length ? colors.map((col) => mix(col, [0.05, 0.05, 0.12], 0.55)) : base;
    const blobs = 14;
    for (let i = 0; i < blobs; i++) {
      const col = rgb(palette[i % palette.length], 1);
      const r = size * (0.12 + 0.22 * random());
      const a = random() * TAU;
      const d = size * (0.08 + 0.36 * Math.sqrt(random()));
      const x = size / 2 + Math.cos(a) * d;
      const y = size / 2 + Math.sin(a) * d;
      const grad = g.createRadialGradient(x, y, 0, x, y, r);
      const alpha = 0.05 + 0.07 * random();
      grad.addColorStop(0, rgba(col, alpha));
      grad.addColorStop(0.6, rgba(col, alpha * 0.35));
      grad.addColorStop(1, rgba(col, 0));
      g.fillStyle = grad;
      g.fillRect(0, 0, size, size);
    }
    nebula = c;
  }

  function resize(width, height, devicePixelRatio) {
    cssW = Math.max(1, width);
    cssH = Math.max(1, height);
    dpr = Math.min(2, Math.max(1, devicePixelRatio || 1));
    applySize();
  }

  function applySize() {
    scale = dpr * (quality < 0.3 ? 0.75 : 1);
    canvas.width = Math.max(1, Math.round(cssW * scale));
    canvas.height = Math.max(1, Math.round(cssH * scale));
    buildField();
  }

  function setQuality(q) {
    const next = Math.min(1, Math.max(0, q));
    const rebuild = (next < 0.3) !== (quality < 0.3) || Math.abs(next - quality) > 0.25;
    quality = next;
    if (rebuild) applySize();
  }

  function drawBackground(scene) {
    const { width: W, height: H } = scene.viewport;
    const cx = scene.center.x;
    const cy = scene.center.y;
    const bg = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.hypot(W, H) * 0.75);
    bg.addColorStop(0, '#0a0e1d');
    bg.addColorStop(0.5, '#05070f');
    bg.addColorStop(1, '#010205');
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    drawCalls++;

    const key = scene.hostColors.map((c) => c.map((v) => v.toFixed(2)).join(',')).join('|');
    if (!nebula || key !== nebulaKey) {
      nebulaKey = key;
      buildNebula(scene.hostColors);
    }
    const diag = Math.hypot(W, H) * 2.1;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = 0.95;
    ctx.translate(cx + scene.parallax.x * 4, cy + scene.parallax.y * 4);
    ctx.rotate(-scene.rotation * 0.18);
    ctx.drawImage(nebula, -diag / 2, -diag / 2, diag, diag);
    ctx.restore();
    drawCalls++;

    const tints = ['218,226,255', '255,240,222', '226,236,255'];
    for (const layer of field) {
      const rot = -scene.rotation * layer.rot;
      const ox = cx - scene.parallax.x * layer.shift;
      const oy = cy - scene.parallax.y * layer.shift;
      const s = layer.stars;
      for (let bucket = 0; bucket < 4; bucket++) {
        ctx.fillStyle = `rgba(${tints[(bucket + layer.tint) % 3]},${(0.25 + bucket * 0.25).toFixed(2)})`;
        ctx.beginPath();
        for (let i = 0; i < layer.n; i++) {
          const a = s[i * 4 + 3];
          if (Math.min(3, Math.floor(a * 4)) !== bucket) continue;
          const ang = s[i * 4 + 1] + rot;
          const x = ox + Math.cos(ang) * s[i * 4];
          const y = oy + Math.sin(ang) * s[i * 4];
          if (x < -2 || y < -2 || x > W + 2 || y > H + 2) continue;
          const z = s[i * 4 + 2];
          ctx.rect(x - z / 2, y - z / 2, z, z);
        }
        ctx.fill();
        drawCalls++;
      }
    }
  }

  function drawVoid(s) {
    const v = s.nova ? s.nova.void : 0;
    if (v < 0.01) return;
    const R = s.baseRadius * 7;
    const g = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, R);
    g.addColorStop(0, `rgba(0,0,0,${(0.94 * v).toFixed(3)})`);
    g.addColorStop(0.45, `rgba(0,0,0,${(0.62 * v).toFixed(3)})`);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = g;
    ctx.fillRect(s.x - R, s.y - R, R * 2, R * 2);
    drawCalls++;
  }

  function drawOrbits(list, front, starX, starY, starR) {
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineWidth = 1;
    for (const o of list) {
      if (o.count < 2) continue;
      const col = rgb(o.color);
      const pts = o.points;
      ctx.strokeStyle = rgba(col, o.alpha * (front ? 1 : 0.42));
      ctx.beginPath();
      let pen = false;
      for (let k = 0; k <= o.count; k++) {
        const i = (k % o.count) * 3;
        const j = ((k + 1) % o.count) * 3;
        const f = (pts[i + 2] + pts[j + 2]) / 2;
        const inFront = f >= 0;
        const hidden = !inFront && Math.hypot(pts[i] - starX, pts[i + 1] - starY) < starR;
        if (inFront === front && !hidden && k < o.count) {
          if (!pen) ctx.moveTo(pts[i], pts[i + 1]);
          ctx.lineTo(pts[j], pts[j + 1]);
          pen = true;
        } else {
          pen = false;
        }
      }
      ctx.stroke();
      drawCalls++;
    }
  }

  function drawPlanet(p) {
    if (p.alpha < 0.01) return;
    const a = p.alpha;
    const light = rgb(p.lightColor);
    if (p.trailCount > 1) {
      ctx.globalCompositeOperation = 'lighter';
      ctx.lineCap = 'round';
      const n = p.trailCount;
      for (let i = 0; i < n - 1; i++) {
        const f = 1 - i / (n - 1);
        ctx.strokeStyle = rgba(light, a * 0.3 * f * f);
        ctx.lineWidth = Math.max(0.8, p.radius * 0.75 * f);
        ctx.beginPath();
        ctx.moveTo(p.trail[i * 2], p.trail[i * 2 + 1]);
        ctx.lineTo(p.trail[i * 2 + 2], p.trail[i * 2 + 3]);
        ctx.stroke();
      }
      drawCalls++;
    }
    const L = p.lightIntensity;
    const lit = rgb(mix(p.color, p.lightColor, 0.35), 0.35 + 0.75 * L);
    const mid = rgb(p.color, 0.25 + 0.4 * L);
    const dark = rgb(p.color, 0.05);
    const lx = p.lightDir[0];
    const ly = -p.lightDir[1];
    const r = p.radius;
    const g = ctx.createRadialGradient(p.x + lx * r * 0.55, p.y + ly * r * 0.55, r * 0.08, p.x, p.y, r * 1.25);
    g.addColorStop(0, rgba(lit, a));
    g.addColorStop(0.55, rgba(mid, a));
    g.addColorStop(1, rgba(dark, a));
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, TAU);
    ctx.fill();
    ctx.globalCompositeOperation = 'lighter';
    ctx.strokeStyle = rgba(light, a * 0.25 * Math.min(1, L));
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    ctx.arc(p.x, p.y, r + 0.3, Math.atan2(ly, lx) - 1.2, Math.atan2(ly, lx) + 1.2);
    ctx.stroke();
    drawCalls += 2;
  }

  function drawDisk(s, col, hot, half) {
    const w = s.working;
    if (w < 0.01) return;
    const R = s.baseRadius;
    const inner = Math.max(s.radius * 1.15, R * 1.2);
    const outer = R * 2.6;
    ctx.save();
    ctx.translate(s.x, s.y);
    ctx.rotate(-s.diskAngle);
    ctx.scale(1, Math.max(0.1, 1 - s.diskTilt));
    ctx.beginPath();
    if (half === 'back') ctx.rect(-outer * 1.2, -outer * 1.2, outer * 2.4, outer * 1.2);
    else ctx.rect(-outer * 1.2, 0, outer * 2.4, outer * 1.2);
    ctx.clip();
    ctx.globalCompositeOperation = 'lighter';
    const g = ctx.createRadialGradient(0, 0, inner * 0.95, 0, 0, outer);
    const k = half === 'front' ? 1 : 0.8;
    g.addColorStop(0, rgba(hot, 0.85 * w * k));
    g.addColorStop(0.22, rgba(col, 0.55 * w * k));
    g.addColorStop(0.65, rgba(col, 0.14 * w * k));
    g.addColorStop(1, rgba(col, 0));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, outer, 0, TAU);
    ctx.arc(0, 0, inner, 0, TAU, true);
    ctx.fill();
    ctx.lineCap = 'round';
    for (let i = 0; i < 10; i++) {
      const rr = inner + (outer - inner) * ((i + 0.5) / 10);
      const speed = Math.pow(inner / rr, 1.5);
      const start = -s.spin * speed * 1.3 + i * 2.399 + s.variant * TAU;
      ctx.strokeStyle = rgba(hot, (0.16 + 0.3 * (1 - i / 10)) * w * k);
      ctx.lineWidth = Math.max(0.8, R * 0.08);
      ctx.beginPath();
      ctx.arc(0, 0, rr, start, start + 0.7 + (i % 3) * 0.35);
      ctx.stroke();
    }
    ctx.restore();
    drawCalls += 3;
  }

  function drawDust(s, time) {
    const w = s.working;
    if (w < 0.05 || quality < 0.35) return;
    const R = s.baseRadius;
    const hot = rgb(mix(s.color, WHITE, 0.6));
    const squash = Math.max(0.1, 1 - s.diskTilt);
    const ca = Math.cos(-s.diskAngle);
    const sa = Math.sin(-s.diskAngle);
    ctx.globalCompositeOperation = 'lighter';
    ctx.fillStyle = rgba(hot, 0.7 * w);
    ctx.beginPath();
    for (let k = 0; k < 16; k++) {
      const ph = (time * 0.32 + k / 16 + s.variant) % 1;
      const rr = R * (5.2 - 3.9 * ph);
      const ang = k * 2.4 - s.spin * 0.5 - ph * 3.2;
      const lx = Math.cos(ang) * rr;
      const ly = Math.sin(ang) * rr * squash;
      const x = s.x + lx * ca - ly * sa;
      const y = s.y + lx * sa + ly * ca;
      const size = 0.6 + 1.1 * Math.sin(Math.PI * ph);
      ctx.rect(x - size / 2, y - size / 2, size, size);
    }
    ctx.fill();
    drawCalls++;
  }

  function drawStar(s, time) {
    const R = s.baseRadius;
    const r = s.radius;
    const w = s.working;
    const wait = s.waiting;
    const em = s.emission * s.brightness;
    const col = rgb(s.color, 0.55 + 0.6 * Math.min(1.2, em));
    const hot = rgb(mix(s.color, WHITE, 0.72), Math.min(1.3, 0.6 + 0.5 * em));
    if (em > 0.01) {
      const cr = R * (3.4 + 1.3 * wait + 0.9 * wait * s.pulse) * (0.55 + 0.45 * Math.min(1, r / Math.max(R, 1e-3)));
      const a = Math.min(1, 0.48 * em * (1 - 0.4 * w) * (1 + 0.5 * s.highlight));
      const g = ctx.createRadialGradient(s.x, s.y, Math.max(0.5, r * 0.5), s.x, s.y, cr);
      g.addColorStop(0, rgba(col, a));
      g.addColorStop(0.16, rgba(col, a * 0.42));
      g.addColorStop(0.45, rgba(col, a * 0.1));
      g.addColorStop(1, rgba(col, 0));
      ctx.globalCompositeOperation = 'lighter';
      ctx.fillStyle = g;
      ctx.fillRect(s.x - cr, s.y - cr, cr * 2, cr * 2);
      drawCalls++;
    }
    drawDisk(s, col, hot, 'back');
    if (r > 0.25) {
      const litW = 1 - w;
      ctx.globalCompositeOperation = 'source-over';
      if (litW > 0.01) {
        const core = ctx.createRadialGradient(s.x - r * 0.22, s.y - r * 0.22, r * 0.05, s.x, s.y, r);
        core.addColorStop(0, rgba(rgb(mix(s.color, WHITE, 0.93), 1.2), litW));
        core.addColorStop(0.5, rgba(hot, litW));
        core.addColorStop(1, rgba(col, litW));
        ctx.fillStyle = core;
        ctx.beginPath();
        ctx.arc(s.x, s.y, r, 0, TAU);
        ctx.fill();
        drawCalls++;
      }
      if (w > 0.01) {
        ctx.fillStyle = `rgba(1,2,5,${w.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(s.x, s.y, r, 0, TAU);
        ctx.fill();
        drawCalls++;
      }
    }
    for (const b of s.blobs) drawBlob(s, b, col, hot);
    drawDisk(s, col, hot, 'front');
    if (r > 0.25) {
      ctx.globalCompositeOperation = 'lighter';
      if (w > 0.01) {
        // Photon ring and the lensed far side of the disk arching over the shadow.
        ctx.strokeStyle = rgba(hot, 0.95 * w);
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.arc(s.x, s.y, r * 1.04, 0, TAU);
        ctx.stroke();
        ctx.save();
        ctx.translate(s.x, s.y);
        ctx.rotate(-s.diskAngle);
        ctx.strokeStyle = rgba(col, 0.55 * w);
        ctx.lineWidth = Math.max(1, R * 0.16);
        ctx.beginPath();
        ctx.arc(0, 0, r * 1.3, Math.PI + 0.35, TAU - 0.35);
        ctx.stroke();
        ctx.restore();
        drawCalls += 2;
      }
      ctx.strokeStyle = rgba(hot, 0.45 * Math.min(1, em) * (1 - w));
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(s.x, s.y, r, 0, TAU);
      ctx.stroke();
      drawCalls++;
    }
    if (wait > 0.01) {
      ctx.globalCompositeOperation = 'lighter';
      for (let k = 0; k < 3; k++) {
        const ph = (time * 0.55 + k / 3 + s.variant) % 1;
        const rr = Math.max(r, R) * (1.08 + 1.6 * ph);
        ctx.strokeStyle = rgba(hot, (1 - ph) * (1 - ph) * 0.6 * wait * (0.5 + 0.5 * s.pulse));
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.arc(s.x, s.y, rr, 0, TAU);
        ctx.stroke();
      }
      drawCalls++;
    }
    if (s.highlight > 0.01) {
      const rr = Math.max(r * 1.5, R * 2.9);
      ctx.globalCompositeOperation = 'lighter';
      ctx.strokeStyle = rgba(hot, 0.6 * s.highlight);
      ctx.lineWidth = 1;
      for (let k = 0; k < 4; k++) {
        const a0 = k * (Math.PI / 2) + Math.PI / 4 - 0.32;
        ctx.beginPath();
        ctx.arc(s.x, s.y, rr, a0, a0 + 0.64);
        ctx.stroke();
      }
      drawCalls++;
    }
  }

  function drawBlob(s, b, col, hot) {
    const color = rgba(mix(hot, col, 0.55).map(Math.round), 1);
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = color;
    const dx = b.x - s.x;
    const dy = b.y - s.y;
    const d = Math.hypot(dx, dy);
    const coreR = Math.max(s.radius, s.baseRadius * 0.5);
    if (b.blend > 0.02 && d > 0.5) {
      const ux = dx / d;
      const uy = dy / d;
      const nx = -uy;
      const ny = ux;
      const neck = Math.min(b.radius, coreR) * (0.12 + 0.75 * b.blend);
      const wc = Math.min(coreR * 0.75, b.radius * 1.7);
      const wb = b.radius * 0.92;
      const mx = s.x + ux * d * 0.55;
      const my = s.y + uy * d * 0.55;
      const sx = s.x + ux * coreR * 0.55;
      const sy = s.y + uy * coreR * 0.55;
      ctx.beginPath();
      ctx.moveTo(sx + nx * wc, sy + ny * wc);
      ctx.quadraticCurveTo(mx + nx * neck, my + ny * neck, b.x + nx * wb, b.y + ny * wb);
      ctx.lineTo(b.x - nx * wb, b.y - ny * wb);
      ctx.quadraticCurveTo(mx - nx * neck, my - ny * neck, sx - nx * wc, sy - ny * wc);
      ctx.closePath();
      ctx.fill();
      drawCalls++;
    }
    ctx.beginPath();
    ctx.arc(b.x, b.y, b.radius, 0, TAU);
    ctx.fill();
    drawCalls++;
  }

  function drawBurst(s, scene) {
    const n = s.nova;
    if (!n || n.burst < 0.004) return;
    const H = scene.viewport.height;
    const b = n.burst;
    const R = s.baseRadius;
    const col = rgb(s.color, 1.1);
    const hot = rgb(mix(s.color, WHITE, 0.75), 1.2);
    const flicker = scene.reducedMotion ? 1 : 0.88 + 0.12 * Math.sin(scene.time * 83 + s.variant * 17);
    ctx.globalCompositeOperation = 'lighter';
    const widths = [R * 3.2, R * 1.6, R * 0.8, R * 0.36, Math.max(1.2, R * 0.12)];
    const alphas = [0.06, 0.1, 0.16, 0.3, 0.9];
    for (let i = 0; i < widths.length; i++) {
      const w = widths[i] * (0.45 + 0.75 * b);
      const a = alphas[i] * b * flicker;
      const c = i >= 3 ? hot : col;
      const g = ctx.createLinearGradient(0, 0, 0, H);
      const mid = Math.min(0.999, Math.max(0.001, s.y / H));
      g.addColorStop(0, rgba(c, a * 0.25));
      g.addColorStop(mid, rgba(c, a));
      g.addColorStop(1, rgba(c, a * 0.25));
      ctx.fillStyle = g;
      ctx.fillRect(s.x - w / 2, 0, w, H);
      drawCalls++;
    }
    const fr = R * (2 + 5 * b);
    const flare = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, fr);
    flare.addColorStop(0, rgba([255, 255, 255], 0.95 * b));
    flare.addColorStop(0.2, rgba(hot, 0.55 * b));
    flare.addColorStop(1, rgba(col, 0));
    ctx.fillStyle = flare;
    ctx.fillRect(s.x - fr, s.y - fr, fr * 2, fr * 2);
    ctx.fillStyle = rgba(hot, 0.35 * b);
    ctx.fillRect(s.x - R * 9 * b, s.y - 0.75, R * 18 * b, 1.5);
    const tb = n.elapsed - NOVA_TIMING.implode - NOVA_TIMING.eclipse;
    if (tb > 0 && tb < 1.8) {
      const p = tb / 1.8;
      ctx.strokeStyle = rgba(hot, (1 - p) * (1 - p) * 0.55);
      ctx.lineWidth = 1.5 + 2 * (1 - p);
      ctx.beginPath();
      ctx.arc(s.x, s.y, R * (1.5 + 17 * (1 - (1 - p) ** 3)), 0, TAU);
      ctx.stroke();
    }
    drawCalls += 3;
  }

  const groupPlanets = new Map();
  const groupOrbits = new Map();

  function render(scene) {
    if (disposed) return;
    try {
      drawCalls = 0;
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      drawBackground(scene);
      for (const list of groupPlanets.values()) list.length = 0;
      for (const list of groupOrbits.values()) list.length = 0;
      for (const p of scene.planets) {
        if (!groupPlanets.has(p.starKey)) groupPlanets.set(p.starKey, []);
        groupPlanets.get(p.starKey).push(p);
      }
      for (const o of scene.orbits) {
        if (!groupOrbits.has(o.starKey)) groupOrbits.set(o.starKey, []);
        groupOrbits.get(o.starKey).push(o);
      }
      for (const s of scene.stars) drawVoid(s);
      for (const s of scene.stars) {
        const planets = groupPlanets.get(s.key) || [];
        const orbits = groupOrbits.get(s.key) || [];
        drawOrbits(orbits, false, s.x, s.y, s.radius);
        for (const p of planets) if (p.zOrder > 0) drawPlanet(p);
        drawDust(s, scene.time);
        drawStar(s, scene.time);
        drawOrbits(orbits, true, s.x, s.y, 0);
        for (const p of planets) if (p.zOrder <= 0) drawPlanet(p);
      }
      for (const s of scene.stars) drawBurst(s, scene);
      if (scene.flash > 0.002) {
        ctx.globalCompositeOperation = 'lighter';
        ctx.fillStyle = `rgba(210,225,255,${(scene.flash * 0.32).toFixed(3)})`;
        ctx.fillRect(0, 0, scene.viewport.width, scene.viewport.height);
      }
      const { width: W, height: H } = scene.viewport;
      const vignette = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.35, W / 2, H / 2, Math.hypot(W, H) * 0.62);
      vignette.addColorStop(0, 'rgba(0,0,0,0)');
      vignette.addColorStop(1, 'rgba(0,0,0,0.55)');
      ctx.globalCompositeOperation = 'source-over';
      ctx.fillStyle = vignette;
      ctx.fillRect(0, 0, W, H);
      drawCalls++;
    } catch (error) {
      onError(error);
      throw error;
    }
  }

  return {
    kind: 'canvas2d',
    render,
    resize,
    setQuality,
    stats: () => ({ renderScale: scale / dpr, drawCalls, quality }),
    dispose() {
      disposed = true;
      field = [];
      nebula = null;
    },
  };
}
