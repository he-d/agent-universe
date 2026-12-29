// Agent Universe – demo data source.
//
// LocalModel mirrors the broker's ingest semantics (server.py: status aliases, supernova as an
// event that resets the session to idle, offline removal, stats) and produces the same `state`
// messages. DemoSource drives a LocalModel with a seeded, scripted-then-random scenario:
// three hosts with distinct hues, two or three sessions each, work cycles with sub-agents
// spawning and merging, occasional waiting, supernovas and sessions joining/leaving.
// `?demo=1&seed=7` is fully deterministic because time comes from the simulation clock.

import { mulberry32, crc32 } from './util.js';
import { hslToLinearRgb, HOST_SATURATION, HOST_LIGHTNESS } from './scene.js';

const ALIASES = {
  idle: 'idle',
  ready: 'idle',
  online: 'idle',
  working: 'working',
  busy: 'working',
  running: 'working',
  thinking: 'working',
  waiting: 'waiting',
  input: 'waiting',
  needs_input: 'waiting',
  'needs-input': 'waiting',
  blocked: 'waiting',
  permission: 'waiting',
  question: 'waiting',
  supernova: 'supernova',
  done: 'supernova',
  finished: 'supernova',
  complete: 'supernova',
  completed: 'supernova',
  offline: 'offline',
  ended: 'offline',
  closed: 'offline',
  exit: 'offline',
  stopped: 'offline',
  gone: 'offline',
};

export function normalizeStatus(value) {
  return ALIASES[String(value || '').trim().toLowerCase()] || null;
}

function hueHex(hue) {
  const s = 0.85;
  const l = 0.62;
  const k = (n) => (n + hue / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return `#${[f(0), f(8), f(4)].map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`;
}

// Host hue picker – 1:1 port of server.py (pick_hue / host_oklab / oklab_distance / hue_references):
// draw random candidate hues and keep the one whose base colour HSL(hue, 85 %, 62 %) is
// perceptually farthest (OKLab, lightness weighted ½) from the hosts that still matter.
export const HUE_CANDIDATES = 48;
export const HUE_LIGHTNESS_WEIGHT = 0.5;
export const HUE_MEMORY_MS = 7 * 24 * 3600 * 1000; // idle hosts older than this no longer block hues

/** OKLab (L, a, b) of the host base colour for a hue (bottosson.github.io/posts/oklab). */
export function hostOklab(hue) {
  const [r, g, b] = hslToLinearRgb(hue, HOST_SATURATION, HOST_LIGHTNESS);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720033 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

export function oklabDistance(p, q) {
  return Math.sqrt((HUE_LIGHTNESS_WEIGHT * (p[0] - q[0])) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2);
}

export function pickHue(existing, random, candidates = HUE_CANDIDATES) {
  const references = existing.map(hostOklab);
  let bestHue = 0;
  let bestGap = -1;
  for (let i = 0; i < candidates; i++) {
    const hue = random() * 360;
    const colour = hostOklab(hue);
    let gap = Infinity;
    for (const other of references) gap = Math.min(gap, oklabDistance(colour, other));
    if (gap > bestGap) {
      // strict >: the first best candidate wins ties
      bestHue = hue;
      bestGap = gap;
    }
  }
  return (Math.round(bestHue * 10) / 10) % 360;
}

/** In-memory broker model with the same semantics and message shape as server.py. */
export class LocalModel {
  constructor({ now = () => Date.now(), random = Math.random } = {}) {
    this.now = now;
    this.random = random;
    this.hosts = new Map();
    this.sessions = new Map();
    this.rev = 0;
    this.hostSeq = 0;
    this.sessionSeq = 0;
    this.pending = [];
    this.preferredHues = [];
  }

  importState(msg) {
    this.hosts.clear();
    this.sessions.clear();
    this.rev = Number(msg && msg.rev) || 0;
    for (const h of (msg && msg.hosts) || []) {
      this.hosts.set(h.id, { ...h, order: ++this.hostSeq });
    }
    for (const s of (msg && msg.sessions) || []) {
      this.sessions.set(`${s.hostId}\n${s.sessionId}`, { ...s, stats: { ...(s.stats || {}) }, seq: ++this.sessionSeq });
    }
  }

  /** Hues that still block new hosts: hosts with sessions or seen within HUE_MEMORY_MS. */
  hueReferences(now) {
    const active = new Set();
    for (const s of this.sessions.values()) active.add(s.hostId);
    return [...this.hosts.values()].filter((h) => active.has(h.id) || now - h.lastSeen <= HUE_MEMORY_MS).map((h) => h.hue);
  }

  pickHue(now = this.now()) {
    if (this.preferredHues.length) return this.preferredHues.shift();
    return pickHue(this.hueReferences(now), this.random);
  }

  emit(kind, fields) {
    this.pending.push({ kind, ...fields, at: this.now() });
  }

  /** Apply one update payload (POST /api/events semantics). Returns false for invalid input. */
  ingest(update) {
    const hostId = String(update.hostId ?? '').trim();
    const sessionId = String(update.sessionId ?? '').trim();
    const status = normalizeStatus(update.status);
    if (!hostId || !sessionId || !status) return false;
    const now = this.now();
    const key = `${hostId}\n${sessionId}`;
    let session = this.sessions.get(key);
    if (status === 'offline') {
      if (!session) return true;
      this.sessions.delete(key);
      this.emit('leave', { hostId, sessionId, reason: 'offline' });
      this.changed();
      return true;
    }
    let host = this.hosts.get(hostId);
    if (!host) {
      const hue = this.pickHue(now);
      host = { id: hostId, label: hostId, hue, color: hueHex(hue), firstSeen: now, lastSeen: now, sessionCount: 0, order: ++this.hostSeq };
      this.hosts.set(hostId, host);
      this.emit('host', { hostId });
    }
    host.lastSeen = now;
    if (typeof update.hostLabel === 'string') host.label = update.hostLabel.trim() || hostId;
    const count = Number.isFinite(update.subAgentCount) ? Math.max(0, Math.min(999, Math.floor(update.subAgentCount))) : null;
    if (!session) {
      session = {
        hostId,
        sessionId,
        title: update.title || null,
        detail: update.detail || null,
        status: status === 'supernova' ? 'idle' : status,
        subAgentCount: count || 0,
        seed: crc32(`${hostId}\0${sessionId}`),
        createdAt: now,
        updatedAt: now,
        statusSince: now,
        novaCount: 0,
        lastNovaAt: null,
        stats: { tasksCompleted: 0, peakSubAgents: count || 0, subAgentsSpawned: count || 0, workingMs: 0, waitingMs: 0 },
        seq: ++this.sessionSeq,
      };
      this.sessions.set(key, session);
      this.emit('join', { hostId, sessionId });
      if (status === 'supernova') this.nova(session, now);
      this.changed();
      return true;
    }
    session.updatedAt = now;
    if (typeof update.title === 'string') session.title = update.title || null;
    if (typeof update.detail === 'string') session.detail = update.detail || null;
    if (status === 'supernova') {
      this.setStatus(session, 'idle', now, false);
      session.statusSince = now;
      this.setAgents(session, count || 0, false);
      this.nova(session, now);
    } else {
      this.setStatus(session, status, now, true);
      if (count !== null) this.setAgents(session, count, true);
    }
    this.changed();
    return true;
  }

  setStatus(session, status, now, emit) {
    if (status === session.status) return;
    const elapsed = Math.max(0, now - session.statusSince);
    if (session.status === 'working') session.stats.workingMs += elapsed;
    else if (session.status === 'waiting') session.stats.waitingMs += elapsed;
    if (emit) this.emit('status', { hostId: session.hostId, sessionId: session.sessionId, from: session.status, to: status });
    session.status = status;
    session.statusSince = now;
  }

  setAgents(session, count, emit) {
    if (count === session.subAgentCount) return;
    if (emit) this.emit('agents', { hostId: session.hostId, sessionId: session.sessionId, from: session.subAgentCount, to: count });
    if (count > session.subAgentCount) session.stats.subAgentsSpawned += count - session.subAgentCount;
    session.subAgentCount = count;
    session.stats.peakSubAgents = Math.max(session.stats.peakSubAgents, count);
  }

  nova(session, now) {
    session.novaCount += 1;
    session.stats.tasksCompleted += 1;
    session.lastNovaAt = now;
    this.emit('nova', { hostId: session.hostId, sessionId: session.sessionId, novaCount: session.novaCount });
  }

  changed() {
    this.rev += 1;
  }

  /** Build a state message containing the events since the previous call. */
  message(includeEvents = true) {
    const hosts = [...this.hosts.values()].sort((a, b) => a.firstSeen - b.firstSeen || a.order - b.order);
    const rank = new Map(hosts.map((h, i) => [h.id, i]));
    for (const h of hosts) h.sessionCount = 0;
    const sessions = [...this.sessions.values()].sort(
      (a, b) => rank.get(a.hostId) - rank.get(b.hostId) || a.createdAt - b.createdAt || a.seq - b.seq,
    );
    for (const s of sessions) {
      const h = this.hosts.get(s.hostId);
      if (h) h.sessionCount += 1;
    }
    const events = includeEvents ? this.pending : [];
    if (includeEvents) this.pending = [];
    return {
      type: 'state',
      rev: this.rev,
      serverTime: this.now(),
      hosts: hosts.map(({ order, ...h }) => ({ ...h })),
      sessions: sessions.map(({ seq, ...s }) => ({ ...s, stats: { ...s.stats } })),
      events,
    };
  }
}

// ---------------------------------------------------------------------------------------------

const PALETTES = [
  [208, 328, 38],
  [265, 165, 24],
  [190, 292, 44],
  [224, 346, 152],
  [282, 32, 186],
];
const HOSTS = [
  { id: 'workstation', label: 'Workstation' },
  { id: 'macbook-pro', label: 'MacBook Pro' },
  { id: 'homelab', label: 'Homelab' },
];
const PROJECTS = [
  'agent-universe',
  'web-shop',
  'chat-app',
  'design-system',
  'portfolio',
  'image-service',
  'mobile-app',
  'data-pipeline',
  'api-gateway',
  'todo-app',
  'dotfiles',
  'blog-engine',
];
const TOOLS = ['Bash', 'Edit', 'Read', 'Grep', 'Glob', 'Write', 'WebFetch', 'Task', 'TodoWrite', 'MultiEdit', 'WebSearch'];

export class DemoSource {
  constructor({ seed, onMessage, onStatus } = {}) {
    this.kind = 'demo';
    this.explicitSeed = Number.isFinite(seed);
    this.seed = this.explicitSeed ? seed >>> 0 : (Math.random() * 2 ** 32) >>> 0;
    this.onMessage = onMessage || (() => {});
    this.onStatus = onStatus || (() => {});
    this.running = false;
    this.paused = false;
  }

  status() {
    return { state: 'demo', seed: this.seed, explicitSeed: this.explicitSeed, kind: 'demo' };
  }

  /** (Re)start the scenario at simulation time `simTime` (seconds). */
  start(simTime = 0) {
    this.random = mulberry32(this.seed ^ 0x9e3779b9);
    this.t0 = simTime;
    this.t = 0;
    this.epoch = this.explicitSeed ? Date.UTC(2026, 11, 5, 8, 30, 0) : Date.now();
    this.model = new LocalModel({ now: () => this.serverNow(), random: this.random });
    this.queue = [];
    this.brains = new Map();
    this.titlesUsed = new Set();
    this.running = true;
    this.paused = false;
    this.buildOpening();
    this.onStatus(this.status());
    this.onMessage(this.model.message(false), { snapshot: true });
  }

  stop() {
    this.running = false;
  }

  pause(value = true) {
    this.paused = !!value;
  }

  serverNow() {
    return this.epoch + Math.round(this.t * 1000);
  }

  rand(min, max) {
    return min + (max - min) * this.random();
  }

  pick(list) {
    return list[Math.floor(this.random() * list.length)];
  }

  uuid() {
    const hex = () =>
      Math.floor(this.random() * 2 ** 32)
        .toString(16)
        .padStart(8, '0');
    const a = hex() + hex() + hex() + hex();
    return `${a.slice(0, 8)}-${a.slice(8, 12)}-4${a.slice(13, 16)}-${'89ab'[Math.floor(this.random() * 4)]}${a.slice(17, 20)}-${a.slice(20, 32)}`;
  }

  freshTitle() {
    const free = PROJECTS.filter((p) => !this.titlesUsed.has(p));
    const title = free.length ? this.pick(free) : `${this.pick(PROJECTS)}-${Math.floor(this.rand(2, 9))}`;
    this.titlesUsed.add(title);
    return title;
  }

  at(time, fn) {
    this.queue.push({ time, fn, seq: this.queue.length });
    this.queue.sort((a, b) => a.time - b.time || a.seq - b.seq);
  }

  send(update) {
    this.model.ingest(update);
  }

  buildOpening() {
    const palette = PALETTES[this.seed % PALETTES.length].map((h) => Math.round((h + this.rand(-6, 6) + 360) % 360));
    this.model.preferredHues = palette.slice();
    const now = this.serverNow();
    const ago = (minutes) => now - Math.round(minutes * 60000);
    const create = (hostIndex, status, agents, detail, sinceMin, ageMin) => {
      const host = HOSTS[hostIndex];
      const sessionId = this.uuid();
      const title = this.freshTitle();
      this.send({ hostId: host.id, hostLabel: host.label, sessionId, status, subAgentCount: agents, title, detail: detail || '' });
      const s = this.model.sessions.get(`${host.id}\n${sessionId}`);
      // Backdate the snapshot so time-in-state and statistics look lived in.
      s.createdAt = ago(ageMin);
      s.statusSince = ago(sinceMin);
      s.updatedAt = ago(Math.min(sinceMin, 0.2));
      s.stats.tasksCompleted = Math.floor(this.rand(0, 7));
      s.novaCount = s.stats.tasksCompleted;
      s.lastNovaAt = s.novaCount ? ago(sinceMin + this.rand(2, 30)) : null;
      s.stats.peakSubAgents = Math.max(agents, Math.floor(this.rand(1, 7)));
      s.stats.subAgentsSpawned = s.stats.peakSubAgents + Math.floor(this.rand(0, 14));
      s.stats.workingMs = Math.round(this.rand(4, 70) * 60000);
      s.stats.waitingMs = Math.round(this.rand(0.5, 9) * 60000);
      return { hostId: host.id, sessionId };
    };
    const s1 = create(0, 'working', 3, 'Edit', 4.2, 95);
    const s2 = create(0, 'idle', 0, '', 12, 180);
    const s3 = create(0, 'working', 1, 'Bash', 1.6, 42);
    const s4 = create(1, 'waiting', 0, 'Bash', 0.8, 64);
    const s5 = create(1, 'idle', 0, '', 26, 140);
    const s6 = create(2, 'working', 2, 'Read', 7.5, 230);
    const s7 = create(2, 'idle', 0, '', 3.1, 18);
    for (const h of this.model.hosts.values()) {
      const index = HOSTS.findIndex((x) => x.id === h.id);
      h.firstSeen = now - (3 - index) * 86400000;
    }
    this.model.pending = [];
    const all = [s1, s2, s3, s4, s5, s6, s7];
    // Scripted opening: something interesting every ~1.2 s for screenshots and first impressions.
    this.at(1.2, () => this.send({ ...s3, status: 'working', subAgentCount: 3, detail: 'Task' }));
    this.at(2.6, () => this.send({ ...s7, status: 'working', subAgentCount: 0, detail: 'Grep' }));
    this.at(3.4, () => this.send({ ...s2, status: 'working', subAgentCount: 2, detail: 'Task' }));
    this.at(4.2, () => this.send({ ...s1, status: 'supernova' }));
    this.at(5.8, () => {
      const id = this.uuid();
      this.send({ hostId: HOSTS[2].id, hostLabel: HOSTS[2].label, sessionId: id, status: 'working', subAgentCount: 1, title: this.freshTitle(), detail: 'Bash' });
      this.brains.set(`${HOSTS[2].id}\n${id}`, { hostId: HOSTS[2].id, sessionId: id, next: 16 + this.rand(0, 5), workStart: 5.8, workTarget: this.rand(12, 24) });
    });
    this.at(7.0, () => this.send({ ...s6, status: 'working', subAgentCount: 4, detail: 'Read' }));
    this.at(8.2, () => this.send({ ...s5, status: 'waiting', detail: 'Bash' }));
    this.at(9.4, () => this.send({ ...s4, status: 'working', subAgentCount: 1, detail: 'Edit' }));
    this.at(10.6, () => this.send({ ...s3, status: 'supernova' }));
    this.at(12.2, () => this.send({ ...s6, status: 'working', subAgentCount: 1, detail: 'Grep' }));
    for (const s of all) {
      this.brains.set(`${s.hostId}\n${s.sessionId}`, { ...s, next: 13 + this.rand(0, 8), workStart: 0, workTarget: this.rand(10, 26) });
    }
    this.nextUniverseEvent = 28 + this.rand(0, 14);
  }

  /** Advance the scenario to simulation time `simTime`; emits one coalesced message per frame. */
  advance(simTime) {
    if (!this.running) return;
    const t = Math.max(0, simTime - this.t0);
    if (t < this.t) return;
    this.t = t;
    if (!this.paused) {
      while (this.queue.length && this.queue[0].time <= t) this.queue.shift().fn();
      for (const [key, brain] of this.brains) {
        if (!this.model.sessions.has(key)) {
          this.brains.delete(key);
          continue;
        }
        if (t >= brain.next) this.think(brain, t);
      }
      if (t >= this.nextUniverseEvent) this.universeEvent(t);
    }
    if (this.model.pending.length) this.onMessage(this.model.message(true), { snapshot: false });
  }

  think(brain, t) {
    const s = this.model.sessions.get(`${brain.hostId}\n${brain.sessionId}`);
    const id = { hostId: brain.hostId, sessionId: brain.sessionId };
    if (s.status === 'idle') {
      const agents = this.random() < 0.45 ? 0 : Math.floor(this.rand(1, 4));
      this.send({ ...id, status: 'working', subAgentCount: agents, detail: this.pick(TOOLS) });
      brain.workStart = t;
      brain.workTarget = this.rand(10, 28);
      brain.next = t + this.rand(2.5, 6);
    } else if (s.status === 'working') {
      if (t - brain.workStart > brain.workTarget) {
        const r = this.random();
        if (r < 0.55) this.send({ ...id, status: 'supernova', subAgentCount: 0 });
        else if (r < 0.8) this.send({ ...id, status: 'waiting', detail: this.random() < 0.6 ? 'Bash' : '' });
        else this.send({ ...id, status: 'idle', subAgentCount: 0, detail: '' });
        brain.next = t + (r < 0.55 ? this.rand(6, 14) : this.rand(6, 13));
      } else {
        if (this.random() < 0.6) {
          const delta = this.random() < 0.55 ? 1 + Math.floor(this.rand(0, 2)) : -1 - Math.floor(this.rand(0, 2));
          const next = Math.max(0, Math.min(7, s.subAgentCount + delta));
          this.send({ ...id, status: 'working', subAgentCount: next, detail: next > s.subAgentCount ? 'Task' : this.pick(TOOLS) });
        } else {
          this.send({ ...id, status: 'working', detail: this.pick(TOOLS) });
        }
        brain.next = t + this.rand(2.5, 6.5);
      }
    } else {
      this.send({ ...id, status: 'working', detail: this.pick(TOOLS) });
      brain.workStart = t - this.rand(0, 6);
      brain.next = t + this.rand(3, 8);
    }
  }

  universeEvent(t) {
    this.nextUniverseEvent = t + this.rand(30, 55);
    const sessions = [...this.model.sessions.values()];
    const byHost = new Map(HOSTS.map((h) => [h.id, 0]));
    for (const s of sessions) byHost.set(s.hostId, (byHost.get(s.hostId) || 0) + 1);
    const canJoin = sessions.length < 9;
    const idle = sessions.filter((s) => s.status === 'idle');
    if ((canJoin && this.random() < 0.55) || sessions.length < 5 || !idle.length) {
      const candidates = HOSTS.filter((h) => (byHost.get(h.id) || 0) < 4);
      if (!candidates.length) return;
      const host = this.pick(candidates);
      const sessionId = this.uuid();
      this.send({ hostId: host.id, hostLabel: host.label, sessionId, status: 'working', subAgentCount: Math.floor(this.rand(0, 3)), title: this.freshTitle(), detail: this.pick(TOOLS) });
      this.brains.set(`${host.id}\n${sessionId}`, { hostId: host.id, sessionId, next: t + this.rand(3, 6), workStart: t, workTarget: this.rand(10, 24) });
    } else {
      const victim = this.pick(idle);
      this.titlesUsed.delete(victim.title);
      this.send({ hostId: victim.hostId, sessionId: victim.sessionId, status: 'offline' });
    }
  }

  /** Test hook / keyboard helpers: apply an update immediately and broadcast it. */
  apply(update) {
    const ok = this.model.ingest(update);
    if (this.model.pending.length || ok) this.onMessage(this.model.message(true), { snapshot: false });
    return ok;
  }

  stateMessage() {
    return this.model ? this.model.message(false) : null;
  }
}
