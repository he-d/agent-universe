// Agent Universe – low-level WebGL2 helpers.
//
// Program compilation with readable diagnostics, render targets with format fallbacks and data
// textures. Nothing in here knows about the scene; renderer.js and the passes build on it.

/**
 * Creates an Error carrying a machine-readable `code` (e.g. 'NO_WEBGL2', 'SHADER_COMPILE').
 * @param {string} message
 * @param {string} code
 * @returns {Error & {code: string}}
 */
export function rendererError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Formats a GLSL info log: the log itself plus the referenced source lines with line numbers and
 * two lines of context, so errors are readable in the console without counting lines.
 */
export function annotateShaderLog(source, log) {
  const lines = source.split('\n');
  const marked = new Set();
  const pattern = /(?:ERROR|WARNING):\s*\d+:(\d+)/g;
  let match;
  while ((match = pattern.exec(log)) !== null) marked.add(Number(match[1]));
  const out = [String(log || '').trim()];
  for (const lineNo of [...marked].sort((a, b) => a - b)) {
    out.push('');
    for (let i = Math.max(1, lineNo - 2); i <= Math.min(lines.length, lineNo + 2); i++) {
      out.push(`${i === lineNo ? '>>' : '  '} ${String(i).padStart(4)} | ${lines[i - 1]}`);
    }
  }
  return out.join('\n');
}

/**
 * Starts compiling and linking a program without querying its status, so the driver can work on
 * all programs in parallel (KHR_parallel_shader_compile). Call finishProgram() afterwards.
 */
export function startProgram(gl, label, vertexSource, fragmentSource) {
  const vs = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs, vertexSource);
  gl.compileShader(vs);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  gl.shaderSource(fs, fragmentSource);
  gl.compileShader(fs);
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  return { label, program, vs, fs, vertexSource, fragmentSource, u: null };
}

/**
 * Checks the link status of a started program, throws a readable error on failure and collects
 * all active uniform locations into `prog.u` (array uniforms are stored without the "[0]").
 */
export function finishProgram(gl, prog) {
  if (!gl.getProgramParameter(prog.program, gl.LINK_STATUS)) {
    const parts = [];
    if (!gl.getShaderParameter(prog.vs, gl.COMPILE_STATUS)) {
      parts.push(`Vertex shader:\n${annotateShaderLog(prog.vertexSource, gl.getShaderInfoLog(prog.vs))}`);
    }
    if (!gl.getShaderParameter(prog.fs, gl.COMPILE_STATUS)) {
      parts.push(`Fragment shader:\n${annotateShaderLog(prog.fragmentSource, gl.getShaderInfoLog(prog.fs))}`);
    }
    if (parts.length === 0) parts.push(`Link error:\n${gl.getProgramInfoLog(prog.program) || '(no log)'}`);
    const code = parts[0].startsWith('Link') ? 'SHADER_LINK' : 'SHADER_COMPILE';
    throw rendererError(`Shader "${prog.label}" could not be created.\n${parts.join('\n\n')}`, code);
  }
  gl.detachShader(prog.program, prog.vs);
  gl.detachShader(prog.program, prog.fs);
  gl.deleteShader(prog.vs);
  gl.deleteShader(prog.fs);
  prog.vs = null;
  prog.fs = null;
  const u = Object.create(null);
  const count = gl.getProgramParameter(prog.program, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < count; i++) {
    const info = gl.getActiveUniform(prog.program, i);
    if (!info) continue;
    u[info.name.replace(/\[0\]$/, '')] = gl.getUniformLocation(prog.program, info.name);
  }
  prog.u = u;
  return prog;
}

/**
 * Detects the colour formats we can render to. HDR targets prefer R11F_G11F_B10F (half the
 * bandwidth of RGBA16F, constant relative precision is fine for light), signed targets need RGBA16F.
 */
export function detectCaps(gl) {
  const colorFloat = !!gl.getExtension('EXT_color_buffer_float');
  const colorHalf = colorFloat || !!gl.getExtension('EXT_color_buffer_half_float');
  return {
    colorFloat,
    colorHalf,
    maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
  };
}

/** Internal formats in order of preference; `null` entries are skipped by the caller. */
export function formatCandidates(gl, caps, kind) {
  if (kind === 'hdr') {
    return [
      caps.colorFloat ? { internal: gl.R11F_G11F_B10F, hdr: true } : null,
      caps.colorHalf ? { internal: gl.RGBA16F, hdr: true } : null,
      { internal: gl.RGBA8, hdr: false },
    ].filter(Boolean);
  }
  // 'signed': lens displacement map (negative values, additive blending).
  return [caps.colorHalf ? { internal: gl.RGBA16F, hdr: true } : null, { internal: gl.RGBA8, hdr: false }].filter(Boolean);
}

/**
 * Creates a texture + framebuffer pair. Returns null when the framebuffer is incomplete so the
 * caller can try the next format.
 */
export function createTarget(gl, width, height, internalFormat, filter) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, internalFormat, width, height);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  if (!ok) {
    gl.deleteFramebuffer(fbo);
    gl.deleteTexture(tex);
    return null;
  }
  return { tex, fbo, width, height, internalFormat };
}

/** Creates a target with the first working format from `candidates`. */
export function createTargetWithFallback(gl, width, height, candidates, filter) {
  for (const format of candidates) {
    const target = createTarget(gl, width, height, format.internal, filter);
    if (target) {
      target.hdr = format.hdr;
      return target;
    }
  }
  return null;
}

export function deleteTarget(gl, target) {
  if (!target) return;
  gl.deleteFramebuffer(target.fbo);
  gl.deleteTexture(target.tex);
}

/** RGBA32F texture used as a per-frame data buffer (read with texelFetch, never filtered). */
export function createDataTexture(gl, width, height) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, width, height);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return { tex, width, height };
}

/** Uploads the first `rows` rows of `data` (tightly packed RGBA floats) into a data texture. */
export function uploadRows(gl, dataTexture, data, rows) {
  if (rows <= 0) return;
  gl.bindTexture(gl.TEXTURE_2D, dataTexture.tex);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, dataTexture.width, rows, gl.RGBA, gl.FLOAT, data, 0);
}
