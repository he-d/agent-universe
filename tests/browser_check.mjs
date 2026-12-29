// Optional end-to-end browser check for the Agent Universe dashboard.
// Requires Node >= 22 (global WebSocket + fetch) and a Chromium browser with a debugging port.
// No npm packages. It only accepts a disposable loopback broker with an EMPTY universe and
// removes every session it creates again (sends "offline"), so it never touches real data.
//
// Windows PowerShell (from the project root, three terminals or background jobs):
//   Remove-Item -Recurse -Force "$env:TEMP\au-qa" -ErrorAction SilentlyContinue
//   $env:AU_HOST = '127.0.0.1'; $env:AU_PORT = '18092'; $env:AU_DATA_FILE = "$env:TEMP\au-qa\hosts.json"; python server.py
//   & "C:\Program Files\Google\Chrome\Application\chrome.exe" --headless=new --remote-debugging-port=9242 `
//       --user-data-dir="$env:TEMP\au-qa-chrome" --no-first-run --no-default-browser-check --hide-scrollbars about:blank
//   $env:APP_URL = 'http://127.0.0.1:18092'; $env:CDP_URL = 'http://127.0.0.1:9242'; node tests/browser_check.mjs
//
// Linux bash (without a GPU, SwiftShader provides WebGL2):
//   QA=$(mktemp -d)
//   AU_HOST=127.0.0.1 AU_PORT=18092 AU_DATA_FILE="$QA/hosts.json" python3 server.py &
//   chromium --headless=new --remote-debugging-port=9242 --user-data-dir="$QA/chrome" --no-first-run \
//       --hide-scrollbars --use-angle=swiftshader --enable-unsafe-swiftshader about:blank &
//   APP_URL=http://127.0.0.1:18092 CDP_URL=http://127.0.0.1:9242 node tests/browser_check.mjs
//
// Environment: APP_URL (default http://127.0.0.1:18092), CDP_URL (default http://127.0.0.1:9242),
// QA_OUTPUT (screenshot folder, default <tmp>/agent-universe-browser-qa).
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const app = (process.env.APP_URL || 'http://127.0.0.1:18092').replace(/\/+$/, '');
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(app).hostname), 'Browser tests require a disposable loopback broker.');
const cdpUrl = process.env.CDP_URL || 'http://127.0.0.1:9242';
const output = process.env.QA_OUTPUT || path.join(os.tmpdir(), 'agent-universe-browser-qa');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const health = await (await fetch(app + '/api/health')).json();
assert.equal(health.status, 'ok', 'Broker is not healthy');
const initial = await (await fetch(app + '/api/state')).json();
assert.equal(initial.sessions.length, 0, 'Use a fresh, empty broker (0 sessions), never your real universe.');
await fs.mkdir(output, { recursive: true });

// --- minimal CDP client -------------------------------------------------------------------------
const version = await (await fetch(cdpUrl + '/json/version')).json();
const ws = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true });
  ws.addEventListener('error', reject, { once: true });
});
let sequence = 0;
let session;
let target;
const pending = new Map();
const browserErrors = [];
ws.addEventListener('message', (event) => {
  const message = JSON.parse(event.data);
  if (message.id) {
    const task = pending.get(message.id);
    if (task) {
      pending.delete(message.id);
      message.error ? task.reject(Error(JSON.stringify(message.error))) : task.resolve(message.result);
    }
    return;
  }
  if (message.sessionId !== session) return;
  if (message.method === 'Runtime.exceptionThrown') {
    const d = message.params.exceptionDetails;
    browserErrors.push('exception: ' + (d.exception?.description || d.text));
  } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
    browserErrors.push('console.error: ' + message.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  } else if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
    browserErrors.push(`${message.params.entry.source}: ${message.params.entry.text}`);
  }
});
function send(method, params = {}, sessionId = session) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(id);
      reject(Error('CDP timeout: ' + method));
    }, 30000);
    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timeout);
        reject(error);
      },
    });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}
async function evaluate(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}
async function wait(expression, label = expression, timeout = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      if (await evaluate(expression)) return;
    } catch {
      /* page still loading */
    }
    await sleep(60);
  }
  throw Error('UI condition timed out: ' + label);
}
async function viewport(width, height) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 640 });
}
async function shot(name) {
  const image = await send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(output, name + '.png');
  await fs.writeFile(file, Buffer.from(image.data, 'base64'));
  return file;
}
async function load(query = '') {
  await send('Page.navigate', { url: app + '/' + query });
  await wait('window.__AU__ && window.__AU__.app.renderer && window.__AU__.app.netState === "live"', 'dashboard connected');
}

// --- broker helpers -----------------------------------------------------------------------------
const created = new Set();
async function post(updates) {
  const list = Array.isArray(updates) ? updates : [updates];
  for (const u of list) if (u.status !== 'offline') created.add(`${u.hostId}\n${u.sessionId}`);
  const response = await fetch(app + '/api/events', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(updates) });
  assert.equal(response.status, 200, `POST /api/events failed: ${response.status} ${await response.text()}`);
}
const key = (hostId, sessionId) => JSON.stringify(`${hostId}\n${sessionId}`);
const entity = (k) => `(() => { const e = __AU__.world.sessions.get(${k}); if (!e) return null;
  return { life: e.life, status: e.status, nova: e.nova ? e.nova.phase : null, orbiting: e.planets.filter((p) => p.state === 'orbit').length,
    planets: e.planets.length, w: e.weights, fade: e.fade }; })()`;
const ent = async (k) => evaluate(entity(k));

const A = { hostId: 'qa-alpha', hostLabel: 'QA Alpha' };
const B = { hostId: 'qa-beta', hostLabel: 'QA Beta' };
const S1 = { ...A, sessionId: 'qa-session-1', title: 'qa-universe' };
const S2 = { ...A, sessionId: 'qa-session-2', title: 'qa-docs' };
const S3 = { ...B, sessionId: 'qa-session-3', title: 'qa-backup' };
const K1 = key(S1.hostId, S1.sessionId);
const K2 = key(S2.hostId, S2.sessionId);
const K3 = key(S3.hostId, S3.sessionId);

try {
  target = (await send('Target.createTarget', { url: 'about:blank' }, null)).targetId;
  session = (await send('Target.attachToTarget', { targetId: target, flatten: true }, null)).sessionId;
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Log.enable');
  await viewport(1440, 900);

  // 1+2) Dashboard with the WebGL renderer, empty universe.
  await load();
  assert.equal(await evaluate('document.documentElement.lang'), 'en');
  assert.equal(await evaluate('__AU__.renderer().kind'), 'webgl', 'WebGL renderer expected: ' + JSON.stringify(await evaluate('__AU__.renderer()')));
  await wait('!document.querySelector("#empty").hidden && document.querySelector("#empty").dataset.variant === "empty"', 'empty state');
  assert.match(await evaluate('document.querySelector("#empty-code").textContent'), /^python reporter\/universe_reporter\.py install --server https?:\/\/\S+[^/]$/);
  assert.match(await evaluate('document.querySelector("#conn-text").textContent'), /^Live/);

  // 3a) join: 2 hosts, 3 idle sessions.
  await post([{ ...S1, status: 'idle' }, { ...S2, status: 'idle' }, { ...S3, status: 'idle' }]);
  await wait('__AU__.world.sessions.size === 3 && __AU__.scene().stars.length === 3', '3 stars');
  await wait(`document.querySelectorAll('.label').length === 3 && [...document.querySelectorAll('.l-title')].map((e) => e.textContent).sort().join() === 'qa-backup,qa-docs,qa-universe'`, 'labels');
  await wait(`document.querySelector('[data-stat="hosts"]').textContent === '2' && document.querySelector('[data-stat="sessions"]').textContent === '3'`, 'stats');
  assert.equal(await evaluate('document.querySelector("#empty").hidden'), true);

  // 3b) working with sub-agents.
  await post([{ ...S1, status: 'working', subAgentCount: 3, detail: 'Bash' }, { ...S3, status: 'working', subAgentCount: 1, detail: 'Read' }]);
  await wait(`(${entity(K1)}).orbiting === 3 && (${entity(K3)}).orbiting === 1`, 'planets in orbit match sub-agent counts');
  await wait(`(${entity(K1)}).w.working > 0.99`, 'working weight');
  assert.equal(await evaluate(`__AU__.scene().planets.filter((p) => p.starKey === ${K1}).length`), 3);
  assert.equal(await evaluate(`document.querySelector('[data-stat="agents"]').textContent`), '4');

  // 3c) waiting → banner + title prefix.
  await post({ ...S2, status: 'waiting', detail: 'Bash' });
  await wait(`document.querySelector('#banner').classList.contains('is-on') && document.title === '(1) Agent Universe'`, 'waiting banner + title');
  assert.match(await evaluate('document.querySelector("#banner").textContent'), /1 session is waiting for input/);
  await wait(`(${entity(K2)}).w.waiting > 0.99 && __AU__.scene().stars.find((s) => s.key === ${K2}).radius > 1.5 * __AU__.scene().stars.find((s) => s.key === ${K2}).baseRadius`, 'waiting expansion');
  assert.equal(await evaluate(`document.querySelector('.label[data-status="waiting"] .l-title').textContent`), 'qa-docs');

  // 3d) back to working.
  await post({ ...S2, status: 'working', subAgentCount: 2, detail: 'Edit' });
  await wait(`!document.querySelector('#banner').classList.contains('is-on') && document.title === 'Agent Universe'`, 'banner cleared');
  await wait(`(${entity(K2)}).orbiting === 2`, 'second star planets');

  // Motion invariants while planets orbit.
  await sleep(1500);
  const orbits = await evaluate('__AU__.checkOrbitsCCW()');
  assert.ok(orbits.ok && orbits.checked >= 6, 'orbits CCW: ' + JSON.stringify(orbits));
  const rotation = await evaluate('__AU__.checkRotationCCW()');
  assert.ok(rotation.ok && rotation.checked === 3, 'rotation CCW: ' + JSON.stringify(rotation));
  assert.deepEqual(await evaluate('__AU__.validate()'), [], 'validateScene');

  // 4) Screenshots at three sizes.
  const shots = [];
  for (const [w, h] of [[1920, 1080], [1280, 800], [390, 844]]) {
    await viewport(w, h);
    await sleep(1600);
    assert.ok((await evaluate('document.documentElement.scrollWidth')) <= w + 1, `no horizontal overflow at ${w}px`);
    assert.deepEqual(await evaluate('__AU__.validate()'), [], `validateScene at ${w}px`);
    shots.push(await shot(`universe-${w}x${h}`));
  }
  await viewport(1440, 900);
  await sleep(800);

  // 3e) supernova: implode → eclipse → burst → rebirth → idle, planets gone (server sets 0).
  await post({ ...S1, status: 'supernova' });
  await wait(`(${entity(K1)}).nova === 'implode'`, 'nova starts', 5000);
  assert.equal(await evaluate(`document.querySelector('.label[data-status="supernova"] .l-title').textContent`), 'qa-universe');
  await wait(`(${entity(K1)}).nova === 'eclipse' && __AU__.scene().stars.find((s) => s.key === ${K1}).nova.void > 0.5`, 'eclipse', 5000);
  await wait(`(${entity(K1)}).nova === 'burst' && __AU__.scene().stars.find((s) => s.key === ${K1}).nova.burst > 0.3`, 'gamma-ray burst', 5000);
  shots.push(await shot('universe-supernova'));
  assert.ok((await evaluate('__AU__.scene().flash')) > 0, 'burst flash');
  await wait(`(${entity(K1)}).nova === 'rebirth'`, 'rebirth', 5000);
  await wait(`(() => { const e = ${entity(K1)}; return e.nova === null && e.status === 'idle' && e.w.idle > 0.99 && e.planets === 0; })()`, 'back to idle without planets', 8000);
  assert.equal(await evaluate(`document.querySelector('[data-stat="tasks"]').textContent`), '1');
  assert.ok(await evaluate(`[...document.querySelectorAll('.tick-text')].some((e) => e.textContent.includes('supernova'))`), 'ticker shows the nova');

  // 3f) offline: the star dissolves and disappears.
  await post({ ...S3, status: 'offline' });
  created.delete(`${S3.hostId}\n${S3.sessionId}`);
  await wait(`(${entity(K3)}) === null || (${entity(K3)}).life === 'dissolving'`, 'dissolve starts', 4000);
  await wait(`__AU__.world.sessions.size === 2 && document.querySelectorAll('.label').length === 2`, 'session removed', 10000);
  assert.deepEqual(await evaluate('__AU__.validate()'), [], 'validateScene after offline');
  assert.equal(await evaluate('__AU__.renderer().kind'), 'webgl', 'WebGL renderer stayed active');
  assert.deepEqual(browserErrors, [], 'browser errors (WebGL run)');

  // 2b) Canvas2D fallback renders the same universe.
  await load('?renderer=fallback');
  assert.equal(await evaluate('__AU__.renderer().kind'), 'canvas2d');
  await wait('__AU__.scene().stars.length === 2 && __AU__.renderer().stats.drawCalls > 10', 'fallback draws the universe');
  await sleep(1200);
  assert.deepEqual(await evaluate('__AU__.validate()'), [], 'validateScene (fallback)');
  shots.push(await shot('universe-fallback'));
  assert.deepEqual(browserErrors, [], 'browser errors (fallback run)');

  console.log('PASS: empty state, WebGL renderer, join, sub-agent planets, waiting banner + title, supernova sequence, offline dissolve, CCW orbits + rotation, valid scenes, Canvas2D fallback, 3 viewport sizes.');
  console.log('Screenshots:\n  ' + shots.join('\n  '));
} finally {
  // 5) Leave the broker empty again.
  const remaining = [...created].map((k) => {
    const [hostId, sessionId] = k.split('\n');
    return { hostId, sessionId, status: 'offline' };
  });
  if (remaining.length) await fetch(app + '/api/events', { method: 'POST', body: JSON.stringify(remaining) }).catch(() => {});
  const after = await (await fetch(app + '/api/state')).json().catch(() => ({ sessions: [] }));
  if (after.sessions.length) console.warn(`Warning: ${after.sessions.length} session(s) are still in the broker.`);
  if (target) await send('Target.closeTarget', { targetId: target }, null).catch(() => {});
  ws.close();
}
