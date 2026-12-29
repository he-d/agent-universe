// Agent Universe – WebGL2 renderer (implements the Renderer interface of ../scene.js).
//
// Frame structure (all scene targets are HDR, linear light):
//   1. upload    – stars, blobs, planets, trails and orbits go into three RGBA32F data textures;
//                  every instanced pass is attribute-less and reads them with texelFetch.
//   2. nebula    – domain-warped fbm at 1/3–1/5 resolution, rendered in 6–8 bands over as many
//                  frames into a back buffer (constant cost per frame), swapped when complete; its
//                  alpha carries the star-density field (clusters, galactic band).
//   3. lens map  – half resolution: displacement / brightening / void per bending star.
//   4. scene     – background composite (lensed nebula + procedural stars), dust, infall streams,
//                  far orbit halves, back trails and planets, stars (premultiplied: cores occlude),
//                  GRB beams, near orbit halves, front trails and planets.
//   5. bloom     – 13-tap downsample chain (4–6 levels), tent upsample accumulation.
//   6. composite – exposure/flash, vignette, edge chromatic aberration, AgX, dither, grain → canvas.

import { LIMITS } from '../scene.js';
import {
  rendererError,
  startProgram,
  finishProgram,
  detectCaps,
  formatCandidates,
  createTargetWithFallback,
  deleteTarget,
  createDataTexture,
  uploadRows,
} from './gl.js';
import { ScenePacker, STAR_TEXELS, PLANET_TEXELS, ORBIT_TEXELS, MAX_PLANETS } from './pack.js';
import { header } from './shaders/common.js';
import { FULLSCREEN_VS, NEBULA_FS, BACKGROUND_FS } from './shaders/background.js';
import { LENS_VS, LENS_FS } from './shaders/lens.js';
import { DUST_VS, DUST_FS, INFALL_VS, INFALL_FS } from './shaders/particles.js';
import { STAR_VS, STAR_FS } from './shaders/star.js';
import { BEAM_VS, BEAM_FS } from './shaders/beam.js';
import { PLANET_VS, PLANET_FS, TRAIL_VS, TRAIL_FS, ORBIT_VS, ORBIT_FS } from './shaders/bodies.js';
import { DOWNSAMPLE_FS, UPSAMPLE_FS, COMPOSITE_FS } from './shaders/post.js';

const TAU = Math.PI * 2;
/** Shader time wraps at this period (s) to keep float precision; slow loops use the same period. */
const TIME_WRAP = 16384;
/** Radius of the nebula's evolution loop in noise space (slow, seamless drift). */
const NEBULA_LOOP = 7.5;
/** Nebula texture margin per side (fraction of the viewport) covering parallax between updates. */
const NEBULA_MARGIN = 0.06;

/** Texture units with a fixed role, so sampler uniforms are set once per program. */
const UNIT = { stars: 0, planets: 1, orbits: 2, lens: 3, nebula: 4, src: 5, bloom: 6 };

// Background depth layers, far → near: fraction of the universal rotation, parallax shift in CSS
// px at full pointer offset, zoom exponent.
const STAR_LAYERS = [
  { rot: 0.05, par: 3, zoom: 0.04 },
  { rot: 0.08, par: 6, zoom: 0.07 },
  { rot: 0.12, par: 10, zoom: 0.1 },
  { rot: 0.17, par: 16, zoom: 0.14 },
  { rot: 0.24, par: 24, zoom: 0.18 },
];
const NEBULA_LAYER = { rot: 0.035, par: 2, zoom: 0.03 };
const DUST_BANDS = [
  { rot: 0.3, par: 30 },
  { rot: 0.4, par: 45 },
  { rot: 0.52, par: 66 },
  { rot: 0.66, par: 96 },
];

const BLOOM_STRENGTH = 0.06;
const EXPOSURE = 1.0;

/** Maps quality 0..1 to the cost knobs (render scale, nebula, bloom, particle counts). */
function qualitySettings(q) {
  return {
    renderScale: 0.5 + 0.5 * q,
    nebulaDivisor: q >= 0.75 ? 3 : q >= 0.4 ? 4 : 5,
    nebulaBands: q >= 0.75 ? 6 : 8,
    nebulaOctaves: q >= 0.6 ? 5 : 4,
    bloomLevels: 4 + Math.round(2 * q),
    dust: Math.round(800 + 1800 * q),
    infallPerStar: Math.round(96 + 224 * q),
  };
}

/**
 * @param {HTMLCanvasElement} canvas
 * @param {{onError?: (error: Error) => void}} [options]
 * @returns {import('../scene.js').Renderer}
 */
export function createRenderer(canvas, options = {}) {
  const onError = typeof options.onError === 'function' ? options.onError : null;
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
    powerPreference: 'high-performance',
  });
  if (!gl) throw rendererError('WebGL2 is not available in this browser.', 'NO_WEBGL2');

  const packer = new ScenePacker();
  // Per-frame uniform scratch (no allocations while rendering).
  const layerCS = new Float32Array(STAR_LAYERS.length * 2);
  const layerShift = new Float32Array(STAR_LAYERS.length * 2);
  const layerZoom = new Float32Array(STAR_LAYERS.length);
  const bandCS = new Float32Array(DUST_BANDS.length * 2);
  const bandShift = new Float32Array(DUST_BANDS.length * 2);
  const nebNow = { c: 1, s: 0, x: 0, y: 0, zoom: 1 };
  const nebShown = { c: 1, s: 0, x: 0, y: 0, zoom: 1 };
  const nebBuilding = { c: 1, s: 0, x: 0, y: 0, zoom: 1 };

  let quality = 1;
  let settings = qualitySettings(quality);
  let cssW = 0;
  let cssH = 0;
  let dpr = 1;
  let sized = false;
  let lost = false;
  let broken = false;
  let disposed = false;
  let frame = 0;
  let drawCalls = 0;

  /** All GPU resources; rebuilt from scratch after a context loss. */
  let res = null;

  function report(error) {
    console.error(error.message);
    if (onError) {
      try {
        onError(error);
      } catch (callbackError) {
        console.error(callbackError);
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Resource construction

  function buildPrograms(caps) {
    const scratch = createTargetWithFallback(gl, 4, 4, formatCandidates(gl, caps, 'hdr'), gl.LINEAR);
    const hdrOut = scratch && scratch.hdr ? 1 : 0.25;
    const lensProbe = createTargetWithFallback(gl, 4, 4, formatCandidates(gl, caps, 'signed'), gl.LINEAR);
    const lensEncoded = !(lensProbe && lensProbe.hdr);
    deleteTarget(gl, scratch);
    deleteTarget(gl, lensProbe);
    const head = header({ hdrOut, lensEncoded });
    const specs = {
      nebula: [FULLSCREEN_VS, NEBULA_FS],
      background: [FULLSCREEN_VS, BACKGROUND_FS],
      lens: [LENS_VS, LENS_FS],
      dust: [DUST_VS, DUST_FS],
      infall: [INFALL_VS, INFALL_FS],
      star: [STAR_VS, STAR_FS],
      beam: [BEAM_VS, BEAM_FS],
      planet: [PLANET_VS, PLANET_FS],
      trail: [TRAIL_VS, TRAIL_FS],
      orbit: [ORBIT_VS, ORBIT_FS],
      down: [FULLSCREEN_VS, DOWNSAMPLE_FS],
      up: [FULLSCREEN_VS, UPSAMPLE_FS],
      composite: [FULLSCREEN_VS, COMPOSITE_FS],
    };
    // Start every compile first, then query: lets the driver compile in parallel.
    const started = {};
    for (const [name, [vs, fs]] of Object.entries(specs)) started[name] = startProgram(gl, name, head + vs, head + fs);
    const programs = {};
    try {
      for (const name of Object.keys(started)) programs[name] = finishProgram(gl, started[name]);
    } catch (error) {
      for (const p of Object.values(started)) gl.deleteProgram(p.program);
      throw error;
    }
    // Fixed sampler units.
    for (const p of Object.values(programs)) {
      gl.useProgram(p.program);
      if (p.u.uStars) gl.uniform1i(p.u.uStars, UNIT.stars);
      if (p.u.uPlanets) gl.uniform1i(p.u.uPlanets, UNIT.planets);
      if (p.u.uOrbits) gl.uniform1i(p.u.uOrbits, UNIT.orbits);
      if (p.u.uLens) gl.uniform1i(p.u.uLens, UNIT.lens);
      if (p.u.uNebula) gl.uniform1i(p.u.uNebula, UNIT.nebula);
      if (p.u.uSrc) gl.uniform1i(p.u.uSrc, UNIT.src);
      if (p.u.uScene) gl.uniform1i(p.u.uScene, UNIT.src);
      if (p.u.uBloom) gl.uniform1i(p.u.uBloom, UNIT.bloom);
    }
    return { programs, hdrOut, lensEncoded };
  }

  function build() {
    const caps = detectCaps(gl);
    const { programs, hdrOut, lensEncoded } = buildPrograms(caps);
    res = {
      caps,
      programs,
      hdrOut,
      lensEncoded,
      vao: gl.createVertexArray(),
      stars: createDataTexture(gl, STAR_TEXELS, LIMITS.stars),
      planets: createDataTexture(gl, PLANET_TEXELS, MAX_PLANETS),
      orbits: createDataTexture(gl, ORBIT_TEXELS, MAX_PLANETS),
      scene: null,
      lens: null,
      nebula: [null, null],
      bloom: [],
      lensDirty: true,
      nebulaValid: false,
      nebulaShown: 0,
      nebulaBand: 0,
      renderW: 0,
      renderH: 0,
    };
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.DITHER);
    if (sized) allocateTargets();
  }

  function destroyTargets() {
    if (!res) return;
    deleteTarget(gl, res.scene);
    deleteTarget(gl, res.lens);
    deleteTarget(gl, res.nebula[0]);
    deleteTarget(gl, res.nebula[1]);
    for (const t of res.bloom) deleteTarget(gl, t);
    res.scene = null;
    res.lens = null;
    res.nebula = [null, null];
    res.bloom = [];
  }

  function destroy() {
    if (!res) return;
    destroyTargets();
    for (const p of Object.values(res.programs)) gl.deleteProgram(p.program);
    gl.deleteVertexArray(res.vao);
    gl.deleteTexture(res.stars.tex);
    gl.deleteTexture(res.planets.tex);
    gl.deleteTexture(res.orbits.tex);
    res = null;
  }

  function allocateTargets() {
    destroyTargets();
    const backingW = canvas.width;
    const backingH = canvas.height;
    const max = res.caps.maxTextureSize;
    const w = Math.max(1, Math.min(max, Math.round(backingW * settings.renderScale)));
    const h = Math.max(1, Math.min(max, Math.round(backingH * settings.renderScale)));
    const hdr = formatCandidates(gl, res.caps, 'hdr');
    res.scene = createTargetWithFallback(gl, w, h, hdr, gl.LINEAR);
    res.lens = createTargetWithFallback(gl, Math.max(1, w >> 1), Math.max(1, h >> 1), formatCandidates(gl, res.caps, 'signed'), gl.LINEAR);
    const nw = Math.max(8, Math.round((w * (1 + 2 * NEBULA_MARGIN)) / settings.nebulaDivisor));
    const nh = Math.max(8, Math.round((h * (1 + 2 * NEBULA_MARGIN)) / settings.nebulaDivisor));
    // RGBA: the alpha channel carries the star-density field.
    const rgba = formatCandidates(gl, res.caps, 'signed');
    res.nebula = [createTargetWithFallback(gl, nw, nh, rgba, gl.LINEAR), createTargetWithFallback(gl, nw, nh, rgba, gl.LINEAR)];
    let bw = w;
    let bh = h;
    for (let i = 0; i < settings.bloomLevels; i++) {
      bw = Math.max(2, bw >> 1);
      bh = Math.max(2, bh >> 1);
      res.bloom.push(createTargetWithFallback(gl, bw, bh, hdr, gl.LINEAR));
      if (bw <= 4 && bh <= 4) break;
    }
    if (!res.scene || !res.lens || !res.nebula[0] || !res.nebula[1] || res.bloom.some((t) => !t)) {
      throw rendererError('Render targets could not be created.', 'TARGETS');
    }
    res.renderW = w;
    res.renderH = h;
    res.lensDirty = true;
    res.nebulaValid = false;
    res.nebulaBand = 0;
  }

  // ---------------------------------------------------------------------------------------------
  // Context loss

  function onContextLost(event) {
    event.preventDefault();
    lost = true;
    res = null; // GL objects died with the context
  }

  function onContextRestored() {
    lost = false;
    broken = false;
    try {
      build();
    } catch (error) {
      broken = true;
      report(error);
    }
  }

  canvas.addEventListener('webglcontextlost', onContextLost, false);
  canvas.addEventListener('webglcontextrestored', onContextRestored, false);

  try {
    build();
  } catch (error) {
    canvas.removeEventListener('webglcontextlost', onContextLost, false);
    canvas.removeEventListener('webglcontextrestored', onContextRestored, false);
    destroy();
    report(error);
    throw error;
  }

  // ---------------------------------------------------------------------------------------------
  // Per-frame helpers

  function use(program) {
    gl.useProgram(program.program);
    return program.u;
  }

  function bindTexture(unit, tex) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
  }

  function setTarget(target) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
    if (target) gl.viewport(0, 0, target.width, target.height);
    else gl.viewport(0, 0, canvas.width, canvas.height);
  }

  function blendAdditive() {
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
  }

  function blendPremultiplied() {
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  function fullscreen() {
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    drawCalls++;
  }

  function instanced(vertexCount, instances) {
    if (instances <= 0) return;
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, vertexCount, instances);
    drawCalls++;
  }

  /** Uniforms shared by the scene-space instanced passes. */
  function setView(u, time) {
    if (u.uView) gl.uniform2f(u.uView, cssW, cssH);
    if (u.uPxScale) gl.uniform1f(u.uPxScale, res.renderW / cssW);
    if (u.uTime) gl.uniform1f(u.uTime, time);
    if (u.uCssPerPx) gl.uniform1f(u.uCssPerPx, cssW / res.renderW);
  }

  /** Layer transform for a depth fraction; angle reduced in double precision. */
  function layerAngle(rotation, fraction) {
    return (((rotation * fraction) % TAU) + TAU) % TAU;
  }

  function computeLayers(scene) {
    const rot = scene.rotation || 0;
    const px = scene.parallax ? scene.parallax.x || 0 : 0;
    const py = scene.parallax ? scene.parallax.y || 0 : 0;
    const zoom = scene.zoom > 0 ? scene.zoom : 1;
    for (let i = 0; i < STAR_LAYERS.length; i++) {
      const L = STAR_LAYERS[i];
      const a = layerAngle(rot, L.rot);
      layerCS[i * 2] = Math.cos(a);
      layerCS[i * 2 + 1] = Math.sin(a);
      layerShift[i * 2] = -px * L.par;
      layerShift[i * 2 + 1] = py * L.par;
      layerZoom[i] = Math.pow(zoom, L.zoom);
    }
    for (let i = 0; i < DUST_BANDS.length; i++) {
      const B = DUST_BANDS[i];
      const a = layerAngle(rot, B.rot);
      bandCS[i * 2] = Math.cos(a);
      bandCS[i * 2 + 1] = Math.sin(a);
      bandShift[i * 2] = -px * B.par;
      bandShift[i * 2 + 1] = py * B.par;
    }
    const a = layerAngle(rot, NEBULA_LAYER.rot);
    nebNow.c = Math.cos(a);
    nebNow.s = Math.sin(a);
    nebNow.x = -px * NEBULA_LAYER.par;
    nebNow.y = py * NEBULA_LAYER.par;
    nebNow.zoom = Math.pow(zoom, NEBULA_LAYER.zoom);
  }

  /** Half-width of the galactic band in CSS px (follows the viewport size). */
  function bandWidth() {
    return Math.max(140, Math.min(cssW, cssH) * 0.24);
  }

  function copySnapshot(dst, src) {
    dst.c = src.c;
    dst.s = src.s;
    dst.x = src.x;
    dst.y = src.y;
    dst.zoom = src.zoom;
  }

  // ---------------------------------------------------------------------------------------------
  // Passes

  function renderNebulaRows(target, snapshot, scene, rowStart, rowEnd) {
    const u = use(res.programs.nebula);
    setTarget(target);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, rowStart, target.width, rowEnd - rowStart);
    gl.disable(gl.BLEND);
    gl.uniform2f(u.uView, cssW, cssH);
    gl.uniform2f(u.uCenter, scene.center.x, scene.center.y);
    gl.uniform1f(u.uMargin, NEBULA_MARGIN);
    gl.uniform1f(u.uBandWidth, bandWidth());
    gl.uniform2f(u.uSize, target.width, target.height);
    gl.uniform2f(u.uLayerCS, snapshot.c, snapshot.s);
    gl.uniform2f(u.uLayerShift, snapshot.x, snapshot.y);
    gl.uniform1f(u.uLayerZoom, snapshot.zoom);
    const loop = (((scene.time % TIME_WRAP) + TIME_WRAP) % TIME_WRAP) / TIME_WRAP * TAU;
    gl.uniform2f(u.uLoop, Math.cos(loop) * NEBULA_LOOP, Math.sin(loop) * NEBULA_LOOP);
    gl.uniform1i(u.uOctaves, settings.nebulaOctaves);
    gl.uniform1i(u.uHostCount, packer.hostColorCount);
    if (u.uHost) gl.uniform3fv(u.uHost, packer.hostColors);
    fullscreen();
    gl.disable(gl.SCISSOR_TEST);
  }

  function updateNebula(scene) {
    if (!res.nebulaValid) {
      const t = res.nebula[res.nebulaShown];
      copySnapshot(nebShown, nebNow);
      renderNebulaRows(t, nebShown, scene, 0, t.height);
      res.nebulaValid = true;
      res.nebulaBand = 0;
      return;
    }
    const building = res.nebula[1 - res.nebulaShown];
    const bands = settings.nebulaBands;
    if (res.nebulaBand === 0) copySnapshot(nebBuilding, nebNow);
    const h = building.height;
    const y0 = Math.floor((h * res.nebulaBand) / bands);
    const y1 = Math.floor((h * (res.nebulaBand + 1)) / bands);
    renderNebulaRows(building, nebBuilding, scene, y0, y1);
    res.nebulaBand++;
    if (res.nebulaBand >= bands) {
      res.nebulaBand = 0;
      res.nebulaShown = 1 - res.nebulaShown;
      copySnapshot(nebShown, nebBuilding);
    }
  }

  function renderLens(time) {
    const clearValue = res.lensEncoded ? 0.5 : 0;
    if (packer.lensCount === 0) {
      if (!res.lensDirty) return;
      setTarget(res.lens);
      gl.clearColor(clearValue, clearValue, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      res.lensDirty = false;
      return;
    }
    setTarget(res.lens);
    gl.clearColor(clearValue, clearValue, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (res.lensEncoded) gl.disable(gl.BLEND);
    else blendAdditive();
    const u = use(res.programs.lens);
    setView(u, time);
    instanced(4, packer.starCount);
    res.lensDirty = true;
  }

  function renderBackground(scene, time) {
    const u = use(res.programs.background);
    gl.disable(gl.BLEND);
    bindTexture(UNIT.lens, res.lens.tex);
    bindTexture(UNIT.nebula, res.nebula[res.nebulaShown].tex);
    gl.uniform2f(u.uView, cssW, cssH);
    gl.uniform2f(u.uCenter, scene.center.x, scene.center.y);
    gl.uniform1f(u.uMargin, NEBULA_MARGIN);
    gl.uniform1f(u.uBandWidth, bandWidth());
    gl.uniform2f(u.uRtSize, res.renderW, res.renderH);
    gl.uniform1f(u.uPxScale, res.renderW / cssW);
    gl.uniform1f(u.uTime, time);
    gl.uniform1f(u.uTwinkle, scene.reducedMotion ? 0.3 : 1);
    gl.uniform2f(u.uNebCS, nebNow.c, nebNow.s);
    gl.uniform2f(u.uNebShift, nebNow.x, nebNow.y);
    gl.uniform1f(u.uNebZoom, nebNow.zoom);
    gl.uniform2f(u.uNebThenCS, nebShown.c, nebShown.s);
    gl.uniform2f(u.uNebThenShift, nebShown.x, nebShown.y);
    gl.uniform1f(u.uNebThenZoom, nebShown.zoom);
    gl.uniform2fv(u.uLayerCS, layerCS);
    gl.uniform2fv(u.uLayerShift, layerShift);
    gl.uniform1fv(u.uLayerZoom, layerZoom);
    fullscreen();
  }

  function renderDust(scene, time) {
    const u = use(res.programs.dust);
    blendAdditive();
    setView(u, time);
    const cx = scene.center.x;
    const cy = scene.center.y;
    const far = Math.max(Math.hypot(cx, cy), Math.hypot(cssW - cx, cy), Math.hypot(cx, cssH - cy), Math.hypot(cssW - cx, cssH - cy));
    gl.uniform2f(u.uCenter, cx, cy);
    gl.uniform1f(u.uBox, 2 * far + 2 * DUST_BANDS[DUST_BANDS.length - 1].par + 16);
    gl.uniform2fv(u.uBandCS, bandCS);
    gl.uniform2fv(u.uBandShift, bandShift);
    gl.uniform1i(u.uStarCount, packer.starCount);
    instanced(4, settings.dust);
  }

  function renderInfall(time) {
    if (packer.workingCount === 0) return;
    const u = use(res.programs.infall);
    blendAdditive();
    setView(u, time);
    gl.uniform1i(u.uPerStar, settings.infallPerStar);
    instanced(4, packer.starCount * settings.infallPerStar);
  }

  function renderOrbits(time, side) {
    if (packer.orbitCount === 0) return;
    const u = use(res.programs.orbit);
    blendAdditive();
    setView(u, time);
    gl.uniform1f(u.uSide, side);
    instanced((LIMITS.orbitPoints + 1) * 2, packer.orbitCount);
  }

  function renderTrails(time, first, count) {
    if (count <= 0) return;
    const u = use(res.programs.trail);
    blendAdditive();
    setView(u, time);
    gl.uniform1i(u.uFirst, first);
    instanced(LIMITS.trailPoints * 2, count);
  }

  function renderPlanets(time, first, count) {
    if (count <= 0) return;
    const u = use(res.programs.planet);
    blendPremultiplied();
    setView(u, time);
    gl.uniform1i(u.uFirst, first);
    instanced(4, count);
  }

  function renderStars(scene, time) {
    if (packer.starCount === 0) return;
    const u = use(res.programs.star);
    blendPremultiplied();
    setView(u, time);
    gl.uniform1f(u.uMotion, scene.reducedMotion ? 0.3 : 1);
    instanced(4, packer.starCount);
  }

  function renderBeams(scene, time) {
    if (packer.beamCount === 0) return;
    const u = use(res.programs.beam);
    blendAdditive();
    setView(u, time);
    gl.uniform1f(u.uMotion, scene.reducedMotion ? 0 : 1);
    instanced(4, packer.starCount);
  }

  function renderBloom() {
    const levels = res.bloom;
    const down = use(res.programs.down);
    gl.disable(gl.BLEND);
    let src = res.scene;
    for (let i = 0; i < levels.length; i++) {
      const dst = levels[i];
      setTarget(dst);
      bindTexture(UNIT.src, src.tex);
      gl.uniform2f(down.uSrcTexel, 1 / src.width, 1 / src.height);
      gl.uniform2f(down.uDstSize, dst.width, dst.height);
      gl.uniform1f(down.uScale, i === 0 ? 1 / res.hdrOut : 1);
      gl.uniform1i(down.uKaris, i === 0 ? 1 : 0);
      fullscreen();
      src = dst;
    }
    const up = use(res.programs.up);
    blendAdditive();
    for (let i = levels.length - 1; i > 0; i--) {
      const dst = levels[i - 1];
      setTarget(dst);
      bindTexture(UNIT.src, levels[i].tex);
      gl.uniform2f(up.uSrcTexel, 1 / levels[i].width, 1 / levels[i].height);
      gl.uniform2f(up.uDstSize, dst.width, dst.height);
      gl.uniform1f(up.uRadius, 1);
      fullscreen();
    }
    gl.disable(gl.BLEND);
  }

  function renderComposite(scene) {
    setTarget(null);
    const u = use(res.programs.composite);
    gl.disable(gl.BLEND);
    bindTexture(UNIT.src, res.scene.tex);
    bindTexture(UNIT.bloom, res.bloom[0].tex);
    const flash = Math.min(1, Math.max(0, scene.flash || 0));
    gl.uniform2f(u.uCanvas, canvas.width, canvas.height);
    gl.uniform1f(u.uHdrInv, 1 / res.hdrOut);
    gl.uniform1f(u.uBloomStrength, BLOOM_STRENGTH);
    gl.uniform1f(u.uBloomNorm, 1 / res.bloom.length);
    gl.uniform1f(u.uExposure, EXPOSURE);
    gl.uniform1f(u.uFlash, flash);
    gl.uniform1f(u.uAberration, 0.005);
    gl.uniform1f(u.uGrain, scene.reducedMotion ? 0.006 : 0.012);
    gl.uniform1f(u.uFrame, frame % 4096);
    fullscreen();
  }

  // ---------------------------------------------------------------------------------------------
  // Public interface

  function resize(cssWidth, cssHeight, devicePixelRatio) {
    if (disposed) return;
    cssW = Math.max(1, cssWidth || 1);
    cssH = Math.max(1, cssHeight || 1);
    dpr = Math.min(2, Math.max(0.5, devicePixelRatio || 1));
    const w = Math.max(1, Math.round(cssW * dpr));
    const h = Math.max(1, Math.round(cssH * dpr));
    const changed = !sized || canvas.width !== w || canvas.height !== h;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    sized = true;
    if (changed && res && !lost) {
      try {
        allocateTargets();
      } catch (error) {
        broken = true;
        report(error);
      }
    }
  }

  function setQuality(q) {
    const next = Math.min(1, Math.max(0, Number.isFinite(q) ? q : 1));
    if (next === quality) return;
    const prev = settings;
    quality = next;
    settings = qualitySettings(quality);
    const needsTargets =
      prev.renderScale !== settings.renderScale ||
      prev.nebulaDivisor !== settings.nebulaDivisor ||
      prev.bloomLevels !== settings.bloomLevels;
    if (needsTargets && sized && res && !lost) {
      try {
        allocateTargets();
      } catch (error) {
        broken = true;
        report(error);
      }
    }
  }

  function render(scene) {
    if (disposed || lost || broken || !res || !scene) return;
    if (!sized) {
      const vp = scene.viewport || { width: canvas.clientWidth, height: canvas.clientHeight, dpr: 1 };
      resize(vp.width, vp.height, vp.dpr);
      if (broken) return;
    }
    if (!res.scene) return;
    drawCalls = 0;
    frame++;
    const time = ((scene.time % TIME_WRAP) + TIME_WRAP) % TIME_WRAP;

    packer.pack(scene, cssW);
    uploadRows(gl, res.stars, packer.starData, packer.starCount);
    uploadRows(gl, res.planets, packer.planetData, packer.planetCount);
    uploadRows(gl, res.orbits, packer.orbitData, packer.orbitCount);
    computeLayers(scene);

    gl.bindVertexArray(res.vao);
    bindTexture(UNIT.stars, res.stars.tex);
    bindTexture(UNIT.planets, res.planets.tex);
    bindTexture(UNIT.orbits, res.orbits.tex);

    updateNebula(scene);
    renderLens(time);

    setTarget(res.scene);
    renderBackground(scene, time);
    bindTexture(UNIT.lens, res.lens.tex);
    renderDust(scene, time);
    renderInfall(time);
    renderOrbits(time, -1);
    renderTrails(time, 0, packer.planetBack);
    renderPlanets(time, 0, packer.planetBack);
    renderStars(scene, time);
    renderBeams(scene, time);
    renderOrbits(time, 1);
    renderTrails(time, packer.planetBack, packer.planetCount - packer.planetBack);
    renderPlanets(time, packer.planetBack, packer.planetCount - packer.planetBack);
    gl.disable(gl.BLEND);

    renderBloom();
    renderComposite(scene);
    gl.bindVertexArray(null);
  }

  function stats() {
    return { renderScale: settings.renderScale, drawCalls, quality };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    canvas.removeEventListener('webglcontextlost', onContextLost, false);
    canvas.removeEventListener('webglcontextrestored', onContextRestored, false);
    if (!lost && !gl.isContextLost()) destroy();
    res = null;
  }

  return { render, resize, setQuality, stats, dispose };
}
