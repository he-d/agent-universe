// Agent Universe – crisp DOM HUD above the canvas.
//
// Text never goes through the canvas: labels, panels and the detail card are DOM elements placed
// at integer pixel positions (rounded translate values), leader lines are 1 px SVG paths on
// half-pixel coordinates. Server-provided strings are only ever written with textContent.

import {
  STATUS_TEXT,
  STATUS_SHORT,
  formatNumber,
  plural,
  formatSince,
  formatAgo,
  formatDuration,
  formatClock,
  shortId,
  sessionTitle,
  eventText,
} from './format.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const HEX = /^#[0-9a-f]{6}$/i;

// Candidate label positions around a star (screen space, y down) with a mild reading-order bias:
// a near ring right at the star and a far ring for crowded skies.
const RING = [
  { dx: 1, dy: 0, side: 'right', pref: 0 },
  { dx: 0.74, dy: 0.67, side: 'right', pref: 220 },
  { dx: 0.74, dy: -0.67, side: 'right', pref: 260 },
  { dx: -1, dy: 0, side: 'left', pref: 480 },
  { dx: -0.74, dy: 0.67, side: 'left', pref: 640 },
  { dx: -0.74, dy: -0.67, side: 'left', pref: 700 },
  { dx: 0, dy: 1, side: 'below', pref: 860 },
  { dx: 0, dy: -1, side: 'above', pref: 940 },
];
const CANDIDATES = [...RING.map((c) => ({ ...c, far: 0 })), ...RING.map((c) => ({ ...c, far: 1, pref: c.pref + 1400 }))];
const SWITCH_HOLD = 0.9; // s a label keeps its slot before it may move again
const MOVE_TIME = 0.38; // s label glide between slots

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function overlap(ax, ay, aw, ah, bx, by, bw, bh) {
  const w = Math.min(ax + aw, bx + bw) - Math.max(ax, bx);
  const h = Math.min(ay + ah, by + bh) - Math.max(ay, by);
  return w > 0 && h > 0 ? w * h : 0;
}

const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);

export class Hud {
  constructor(handlers = {}) {
    this.handlers = handlers;
    const $ = (id) => document.getElementById(id);
    this.root = $('hud');
    this.labelsEl = $('labels');
    this.leadersEl = $('leaders');
    this.connEl = $('conn');
    this.connText = $('conn-text');
    this.bannerEl = $('banner');
    this.legendEl = $('legend');
    this.legendPanel = $('legend-panel');
    this.tickerEl = $('ticker');
    this.tickerPanel = $('ticker-panel');
    this.tickerSig = null;
    this.cardEl = $('card');
    this.emptyEl = $('empty');
    this.noticeEl = $('notice');
    this.toastEl = $('toast');
    this.statEls = {};
    for (const node of document.querySelectorAll('[data-stat]')) this.statEls[node.dataset.stat] = node;
    this.panels = ['brand', 'stats', 'legend-panel', 'ticker-panel', 'banner', 'card', 'notice'].map($).filter(Boolean);

    this.labels = new Map();
    this.events = [];
    this.titleCache = new Map();
    this.hosts = new Map();
    this.sessions = [];
    this.waitingKeys = '';
    this.source = { kind: 'live', state: 'connecting' };
    this.endpoint = null;
    this.hoverKey = null;
    this.selectedKey = null;
    this.cardKey = null;
    this.cardShownAt = 0;
    this.hoverSince = 0;
    this.visible = true;
    this.mode = '';
    this.viewport = { width: 1, height: 1 };
    this.panelRects = [];
    this.panelsMeasuredAt = -1;
    this.lastSecond = -1;
    this.clock = 0;
    this.collisions = new Set();
    this.boxTmp = { x: 0, y: 0, w: 0, h: 0 };
    this.placed = [];
    this.order = [];
    this.stars = [];
    this.buildCard();
    this.bindEmpty();
    this.noticeTimer = 0;
  }

  // -------------------------------------------------------------------------------------------
  // Setup

  buildCard() {
    const card = this.cardEl;
    card.replaceChildren();
    const head = el('div', 'card-head');
    this.cardHost = el('span', 'card-host');
    this.cardChip = el('span', 'chip');
    this.cardChip.append(el('i'), el('span', 'chip-text'));
    head.append(this.cardHost, this.cardChip);
    this.cardTitle = el('h3', 'card-title');
    const dl = el('dl', 'card-rows');
    this.cardRows = {};
    const rows = [
      ['session', 'Session'],
      ['since', 'Status since'],
      ['tasks', 'Tasks'],
      ['agents', 'Sub-agents'],
      ['working', 'Time working'],
      ['waiting', 'Time waiting'],
      ['detail', 'Activity'],
      ['created', 'Started'],
    ];
    for (const [key, label] of rows) {
      const row = el('div', 'card-row');
      const dd = el('dd');
      row.append(el('dt', null, label), dd);
      dl.append(row);
      this.cardRows[key] = { row, dd };
    }
    this.cardHint = el('p', 'card-hint');
    card.append(head, this.cardTitle, dl, this.cardHint);
  }

  bindEmpty() {
    const button = document.getElementById('empty-demo');
    if (button) button.addEventListener('click', () => this.handlers.onDemo && this.handlers.onDemo());
    const close = document.getElementById('notice-close');
    if (close) close.addEventListener('click', () => this.hideNotice());
  }

  setViewport(width, height) {
    this.viewport.width = width;
    this.viewport.height = height;
    const svg = this.leadersEl;
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    this.panelsMeasuredAt = -1;
    for (const label of this.labels.values()) label.dirty = true;
    this.layoutBanner();
  }

  /** Camera insets and label padding for the auto-framing, by breakpoint. */
  insets() {
    const { width: W, height: H } = this.viewport;
    if (W < 640) {
      return { insets: { top: Math.min(150, H * 0.2), right: 14, bottom: Math.min(96, H * 0.13), left: 14 }, labelPad: { x: 10, y: 14 } };
    }
    if (W < 1000) {
      return { insets: { top: 118, right: 34, bottom: 104, left: 34 }, labelPad: { x: 22, y: 18 } };
    }
    return { insets: { top: 92, right: 64, bottom: 96, left: 64 }, labelPad: { x: 30, y: 20 } };
  }

  setVisible(visible) {
    this.visible = visible;
    this.root.classList.toggle('is-hidden', !visible);
    this.toast(visible ? 'HUD shown' : 'HUD hidden · press H to show it again');
  }

  toast(text) {
    if (!this.toastEl) return;
    setText(this.toastEl, text);
    this.toastEl.classList.add('is-on');
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.toastEl.classList.remove('is-on'), 2200);
  }

  showNotice(text, title = '') {
    const body = document.getElementById('notice-text');
    if (!body) return;
    setText(body, text);
    this.noticeEl.title = title;
    this.noticeEl.hidden = false;
    this.panelsMeasuredAt = -1;
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => this.hideNotice(), 12000);
  }

  hideNotice() {
    this.noticeEl.hidden = true;
    this.panelsMeasuredAt = -1;
  }

  reset() {
    this.events.length = 0;
    this.renderTicker(0);
    for (const label of this.labels.values()) {
      label.el.remove();
      label.path.remove();
    }
    this.labels.clear();
    this.sessions = [];
    this.hosts.clear();
    this.waitingKeys = '';
    this.bannerWaiting = [];
    this.bannerEl.classList.remove('is-on');
    this.bannerEl.replaceChildren();
    this.selectedKey = null;
    this.hoverKey = null;
  }

  // -------------------------------------------------------------------------------------------
  // Data

  setSource(source, endpoint) {
    this.source = source;
    if (endpoint !== undefined) this.endpoint = endpoint;
    this.renderConnection();
    this.renderEmpty();
  }

  renderConnection() {
    const s = this.source;
    let text;
    let state = s.state;
    const target = this.endpoint && this.endpoint.label ? this.endpoint.label : '';
    if (s.kind === 'demo') {
      state = 'demo';
      text = s.explicitSeed ? `Demo · Seed ${s.seed}` : 'Demo';
    } else if (s.kind === 'none') {
      state = 'none';
      text = 'No server';
    } else if (s.state === 'live') {
      text = target ? `Live · ${target}` : 'Live';
    } else if (s.state === 'retry') {
      const secs = Math.max(1, Math.ceil((s.retryAt - Date.now()) / 1000));
      text = `Disconnected · retrying in ${secs} s`;
    } else {
      text = target ? `Connecting to ${target} …` : 'Connecting …';
    }
    if (this.connEl.dataset.state !== state) this.connEl.dataset.state = state;
    setText(this.connText, text);
    this.connEl.title = target ? `Broker: ${target}` : '';
  }

  addLocalEvent(text, now) {
    this.events.unshift({ kind: 'local', text, at: now, color: null, name: '' });
    if (this.events.length > 40) this.events.length = 40;
    this.renderTicker(now);
  }

  onMessage(msg, info, now) {
    if (!msg || msg.type !== 'state') return;
    this.hosts.clear();
    for (const h of msg.hosts || []) if (h && h.id != null) this.hosts.set(String(h.id), h);
    this.sessions = Array.isArray(msg.sessions) ? msg.sessions.filter((s) => s && s.hostId != null) : [];
    // Title collisions within one host → append the short id.
    const seen = new Map();
    for (const s of this.sessions) {
      const k = `${s.hostId}\n${sessionTitle(s)}`;
      seen.set(k, (seen.get(k) || 0) + 1);
    }
    this.collisions.clear();
    for (const s of this.sessions) {
      const key = `${s.hostId}\n${s.sessionId}`;
      if (seen.get(`${s.hostId}\n${sessionTitle(s)}`) > 1) this.collisions.add(key);
      this.titleCache.set(key, sessionTitle(s, this.collisions.has(key)));
    }
    if (this.titleCache.size > 400) {
      const drop = [...this.titleCache.keys()].slice(0, this.titleCache.size - 300);
      for (const k of drop) this.titleCache.delete(k);
    }
    if (!info.snapshot) {
      for (const ev of msg.events || []) this.pushEvent(ev);
    }
    this.renderStats();
    this.renderLegend(now);
    this.renderBanner();
    this.renderTicker(now);
    this.renderEmpty();
  }

  pushEvent(ev) {
    if (!ev || typeof ev.kind !== 'string') return;
    const host = this.hosts.get(String(ev.hostId));
    const color = host && HEX.test(host.color) ? host.color : null;
    let name = '';
    if (ev.kind === 'host') name = host ? host.label || host.id : String(ev.hostId);
    else name = this.titleCache.get(`${ev.hostId}\n${ev.sessionId}`) || shortId(ev.sessionId);
    this.events.unshift({ kind: ev.kind, text: eventText(ev), name, color, at: Number(ev.at) || 0, hostLabel: host ? host.label : '' });
    if (this.events.length > 40) this.events.length = 40;
  }

  renderStats() {
    let working = 0;
    let waiting = 0;
    let agents = 0;
    let tasks = 0;
    const hostIds = new Set();
    for (const s of this.sessions) {
      hostIds.add(String(s.hostId));
      if (s.status === 'working') working++;
      else if (s.status === 'waiting') waiting++;
      agents += Number(s.subAgentCount) || 0;
      tasks += (s.stats && Number(s.stats.tasksCompleted)) || 0;
    }
    const values = { hosts: hostIds.size, sessions: this.sessions.length, working, waiting, agents, tasks };
    for (const [key, value] of Object.entries(values)) {
      const node = this.statEls[key];
      if (node) setText(node, formatNumber(value));
    }
    const waitStat = this.statEls.waiting && this.statEls.waiting.parentElement;
    if (waitStat) waitStat.classList.toggle('is-alert', waiting > 0);
    document.title = waiting > 0 ? `(${waiting}) Agent Universe` : 'Agent Universe';
  }

  renderLegend(now) {
    const counts = new Map();
    for (const s of this.sessions) counts.set(String(s.hostId), (counts.get(String(s.hostId)) || 0) + 1);
    const all = [...this.hosts.values()];
    // Active hosts first (by firstSeen); hosts without sessions only when seen in the last 24 h,
    // at most three of them (dimmed), most recent first.
    const active = all.filter((h) => counts.get(String(h.id))).sort((a, b) => (a.firstSeen || 0) - (b.firstSeen || 0));
    const recent = all
      .filter((h) => !counts.get(String(h.id)) && Number.isFinite(h.lastSeen) && now - h.lastSeen < 86400000)
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .slice(0, 3);
    const maxActive = 7;
    const rows = [...active.slice(0, maxActive), ...recent];
    const hiddenActive = Math.max(0, active.length - maxActive);
    const key = rows.map((h) => `${h.id}|${h.label}|${h.color}|${counts.get(String(h.id)) || 0}`).join('\n') + `|${hiddenActive}`;
    if (key === this.legendKey) return;
    this.legendKey = key;
    const items = rows.map((h) => {
      const n = counts.get(String(h.id)) || 0;
      const li = el('li', n ? 'legend-item' : 'legend-item is-idle');
      const dot = el('i', 'dot');
      if (HEX.test(h.color)) li.style.setProperty('--host', h.color);
      const name = el('span', 'legend-name', h.label || h.id);
      name.title = n ? String(h.id) : `${h.id} · last seen ${formatAgo(now - h.lastSeen)}`;
      li.append(dot, name, el('span', 'legend-count', n ? formatNumber(n) : '–'));
      return li;
    });
    if (hiddenActive) items.splice(maxActive, 0, el('li', 'legend-more', `+ ${formatNumber(hiddenActive)} more`));
    this.legendEl.replaceChildren(...items);
    this.legendPanel.classList.toggle('is-empty', rows.length === 0);
    this.panelsMeasuredAt = -1;
  }

  renderBanner() {
    const waiting = this.sessions.filter((s) => s.status === 'waiting');
    const key = waiting.map((s) => `${s.hostId}\n${s.sessionId}\n${this.titleCache.get(`${s.hostId}\n${s.sessionId}`)}`).join('|');
    if (key !== this.waitingKeys) {
      this.waitingKeys = key;
      this.bannerWaiting = waiting;
      if (!waiting.length) {
        this.bannerEl.classList.remove('is-on');
        this.bannerEl.replaceChildren();
        this.panelsMeasuredAt = -1;
        return;
      }
      this.bannerEl.classList.add('is-on');
    }
    this.layoutBanner();
  }

  /**
   * Fit the attention banner into the free space: on wide screens between the brand and the
   * stats (never overlapping either), otherwise in its own row below the top bar. It shows the
   * count plus at most two names and drops names ("+N") until it fits without overflow.
   */
  layoutBanner() {
    const banner = this.bannerEl;
    const waiting = this.bannerWaiting || [];
    if (!banner.classList.contains('is-on') || !waiting.length) return;
    const W = this.viewport.width;
    let left = W < 640 ? 14 : 24;
    let right = left;
    let below = true;
    if (W >= 1500) {
      const brand = document.getElementById('brand').getBoundingClientRect();
      const stats = document.getElementById('stats').getBoundingClientRect();
      const l = Math.ceil(brand.right + 32);
      const r = Math.ceil(W - stats.left + 32);
      if (W - l - r >= 420) {
        left = l;
        right = r;
        below = false;
      }
    }
    banner.classList.toggle('is-below', below);
    banner.style.left = `${left}px`;
    banner.style.right = `${right}px`;
    banner.style.maxWidth = `${Math.max(120, W - left - right)}px`;
    for (let names = Math.min(2, waiting.length); names >= 0; names--) {
      this.buildBanner(waiting, names);
      if (banner.scrollWidth <= banner.clientWidth + 1) break;
    }
    this.panelsMeasuredAt = -1;
  }

  buildBanner(waiting, maxNames) {
    const count = waiting.length;
    const parts = [
      el('i', 'banner-dot'),
      el('strong', null, count === 1 ? '1 session is waiting for input' : `${formatNumber(count)} sessions are waiting for input`),
    ];
    if (maxNames > 0) {
      const names = el('span', 'banner-names');
      for (const s of waiting.slice(0, maxNames)) {
        const host = this.hosts.get(String(s.hostId));
        const item = el('span', 'banner-item');
        if (host && HEX.test(host.color)) item.style.setProperty('--host', host.color);
        item.append(
          el('span', 'banner-host', host ? host.label || host.id : String(s.hostId)),
          el('span', 'banner-title', this.titleCache.get(`${s.hostId}\n${s.sessionId}`) || sessionTitle(s)),
        );
        names.append(item);
      }
      if (count > maxNames) names.append(el('span', 'banner-more', `+${formatNumber(count - maxNames)}`));
      parts.push(names);
    }
    this.bannerEl.replaceChildren(...parts);
  }

  renderTicker(now) {
    const shown = this.events.slice(0, 6);
    const existing = this.tickerEl.children;
    if (!shown.length) {
      // Keep the panel (constant size → stable camera framing) with a quiet placeholder.
      if (this.tickerSig !== '') {
        this.tickerSig = '';
        this.tickerEl.replaceChildren(el('li', 'tick tick-empty', 'No events yet'));
      }
      return;
    }
    const signature = shown.map((e) => `${e.kind}|${e.at}|${e.name}|${e.text}`).join('\n');
    if (signature !== this.tickerSig) {
      this.tickerSig = signature;
      const items = shown.map((e, i) => {
        const li = el('li', `tick tick-${e.kind}${i === 0 ? ' is-new' : ''}`);
        if (e.color) li.style.setProperty('--host', e.color);
        const time = el('time', 'tick-time', formatAgo(now - e.at));
        const text = el('span', 'tick-text');
        if (e.name) text.append(el('span', 'tick-name', e.name), document.createTextNode(' '));
        text.append(document.createTextNode(e.text));
        li.append(time, el('i', 'dot'), text);
        li.title = e.hostLabel ? `${e.hostLabel} · ${e.name}` : e.name || e.text;
        return li;
      });
      this.tickerEl.replaceChildren(...items);
      this.panelsMeasuredAt = -1;
    } else {
      for (let i = 0; i < shown.length && i < existing.length; i++) setText(existing[i].firstChild, formatAgo(now - shown[i].at));
    }
  }

  renderEmpty() {
    let variant = '';
    const count = this.sessions.length;
    if (this.source.kind === 'none') variant = 'noserver';
    else if (this.source.kind === 'live' && count === 0) variant = this.source.state === 'live' ? 'empty' : 'connecting';
    const node = this.emptyEl;
    if (!variant) {
      if (!node.hidden) node.hidden = true;
      return;
    }
    node.hidden = false;
    node.dataset.variant = variant;
    const title = document.getElementById('empty-title');
    const text = document.getElementById('empty-text');
    const code = document.getElementById('empty-code');
    const base = this.endpoint && this.endpoint.http ? this.endpoint.http : 'http://localhost:8090/';
    const install = 'Run this command once per machine in the agent-universe folder. All Claude Code sessions of that machine then show up here automatically:';
    if (variant === 'empty') {
      setText(title, 'No stars in the sky yet');
      setText(text, `A star lights up here as soon as a Claude Code session reports its status. ${install}`);
    } else if (variant === 'connecting') {
      setText(title, 'Connecting to the broker …');
      setText(text, `The dashboard is connecting to ${this.endpoint ? this.endpoint.label : 'the broker'}. Is the server running? Sessions appear here once the connection is up. To add a machine, run:`);
    } else {
      setText(title, 'No broker configured');
      setText(text, 'Open the dashboard through the broker (e.g. http://localhost:8090/) or specify it with ?server=host:8090. To add a machine, run:');
    }
    setText(code, `python reporter/universe_reporter.py install --server ${base.replace(/\/+$/, '')}`);
  }

  // -------------------------------------------------------------------------------------------
  // Selection

  setHover(key) {
    if (key === this.hoverKey) return;
    this.hoverKey = key;
    this.hoverSince = this.clock;
  }

  select(key) {
    this.selectedKey = key && key !== this.selectedKey ? key : null;
  }

  clearSelection() {
    this.selectedKey = null;
  }

  activeKey() {
    return this.selectedKey || this.hoverKey;
  }

  // -------------------------------------------------------------------------------------------
  // Per frame

  measurePanels() {
    this.panelRects.length = 0;
    for (const node of this.panels) {
      if (node.hidden || node === this.cardEl) continue;
      const style = node.classList;
      if (style.contains('is-empty')) continue;
      if (node === this.bannerEl && !style.contains('is-on')) continue;
      const r = node.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) this.panelRects.push({ x: r.left, y: r.top, w: r.width, h: r.height });
    }
  }

  update(world, now, time) {
    this.clock = time;
    const second = Math.floor(time);
    if (second !== this.lastSecond) {
      this.lastSecond = second;
      this.renderConnection();
      this.renderTicker(now);
    }
    if (this.panelsMeasuredAt < 0 || time - this.panelsMeasuredAt > 0.5) {
      this.measurePanels();
      this.panelsMeasuredAt = time;
      // The camera frames the stars clear of the HUD panels (corners, banner).
      world.camera.keepOut = this.visible ? this.panelRects.slice() : [];
    }
    this.updateLabels(world, now, time);
    this.updateCard(world, now);
  }

  labelFor(ent) {
    let label = this.labels.get(ent.key);
    if (label) return label;
    const node = el('div', 'label');
    node.setAttribute('role', 'listitem');
    const host = el('div', 'l-host');
    const title = el('div', 'l-title');
    const meta = el('div', 'l-meta');
    const chip = el('span', 'chip');
    const chipText = el('span', 'chip-text');
    chip.append(el('i'), chipText);
    const agents = el('span', 'l-agents');
    const since = el('span', 'l-since');
    meta.append(chip, agents, since);
    const detail = el('div', 'l-detail');
    node.append(host, title, meta, detail);
    node.addEventListener('pointerenter', () => this.setHover(ent.key));
    node.addEventListener('pointerleave', () => {
      if (this.hoverKey === ent.key) this.setHover(null);
    });
    node.addEventListener('click', (event) => {
      event.stopPropagation();
      this.select(ent.key);
    });
    this.labelsEl.append(node);
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('class', 'leader');
    this.leadersEl.append(path);
    label = {
      key: ent.key,
      el: node,
      path,
      parts: { host, title, chip, chipText, agents, since, detail },
      w: 0,
      h: 0,
      dirty: true,
      cand: -1,
      switchedAt: -10,
      offX: 0,
      offY: 0,
      fromX: 0,
      fromY: 0,
      animStart: -10,
      opacity: -1,
      status: '',
      color: '',
      d: '',
      align: '',
      x: -9999,
      y: -9999,
    };
    this.labels.set(ent.key, label);
    return label;
  }

  fillLabel(label, ent, now) {
    const s = ent.data || {};
    const p = label.parts;
    const host = ent.host;
    const status = ent.nova ? 'supernova' : ent.status;
    const color = HEX.test(host.color) ? host.color : '#9fb3ff';
    if (label.color !== color) {
      label.color = color;
      label.el.style.setProperty('--host', color);
      label.path.setAttribute('stroke', color);
    }
    let changed = false;
    const set = (node, text) => {
      if (node.textContent !== text) {
        node.textContent = text;
        changed = true;
      }
    };
    set(p.host, host.label || host.id);
    set(p.title, this.titleCache.get(ent.key) || sessionTitle(s));
    set(p.chipText, this.mode === 'minimal' ? STATUS_SHORT[status] : STATUS_TEXT[status]);
    const n = Number(s.subAgentCount) || 0;
    set(p.agents, n ? (this.mode === 'full' ? plural(n, 'sub-agent', 'sub-agents') : formatNumber(n)) : '');
    const since = status === 'supernova' ? 'just now' : formatSince(now - (Number(s.statusSince) || now));
    set(p.since, since);
    const detail = (status === 'working' || status === 'waiting') && typeof s.detail === 'string' ? s.detail : '';
    set(p.detail, detail);
    if (label.status !== status) {
      label.status = status;
      label.el.dataset.status = status;
      label.path.dataset.status = status;
      changed = true;
    }
    const hasDetail = detail ? '1' : '0';
    if (label.el.dataset.detail !== hasDetail) {
      label.el.dataset.detail = hasDetail;
      changed = true;
    }
    const hasAgents = n ? '1' : '0';
    if (label.el.dataset.agents !== hasAgents) {
      label.el.dataset.agents = hasAgents;
      changed = true;
    }
    const titleAttr = `${host.label || host.id} · ${sessionTitle(s)} (${s.sessionId})`;
    if (label.el.title !== titleAttr) label.el.title = titleAttr;
    if (changed) label.dirty = true;
  }

  candidateBox(c, sx, sy, near, w, h, out) {
    const d = c.far ? near * 1.45 + 26 : near;
    const ex = sx + c.dx * d;
    const ey = sy + c.dy * d;
    if (c.side === 'right' || c.side === 'left') {
      out.x = c.side === 'right' ? ex + 10 : ex - 10 - w;
      out.y = c.dy < -0.1 ? ey - h + 13 : c.dy > 0.1 ? ey - 13 : ey - h / 2;
    } else {
      out.x = sx - w / 2;
      out.y = c.side === 'above' ? ey - h : ey;
    }
    out.w = w;
    out.h = h;
    return out;
  }

  /** Label-on-label overlap of a box with the labels already placed this frame (px²). */
  placedOverlap(box) {
    let sum = 0;
    for (const b of this.placed) sum += overlap(box.x, box.y, box.w, box.h, b.x, b.y, b.w, b.h);
    return sum;
  }

  scoreBox(box, self, pref, laterFrom) {
    const { width: W, height: H } = this.viewport;
    const m = 6;
    const area = box.w * box.h;
    let score = pref;
    const inside = overlap(box.x, box.y, box.w, box.h, m, m, W - 2 * m, H - 2 * m);
    score += (area - inside) * 14;
    for (const r of this.panelRects) score += overlap(box.x - 6, box.y - 6, box.w + 12, box.h + 12, r.x, r.y, r.w, r.h) * 9;
    for (const b of this.placed) score += overlap(box.x - 5, box.y - 4, box.w + 10, box.h + 8, b.x, b.y, b.w, b.h) * 16;
    // Lower-priority labels are not placed yet this frame: respect their previous boxes lightly,
    // so this label does not land on them but they still yield if space is scarce.
    const order = this.order;
    for (let j = laterFrom; j < order.length; j++) {
      const b = order[j].label;
      if (b.x > -9000) score += overlap(box.x - 5, box.y - 4, box.w + 10, box.h + 8, b.x, b.y, b.w, b.h) * 3;
    }
    for (const st of this.stars) {
      const cx = Math.max(box.x, Math.min(st.x, box.x + box.w));
      const cy = Math.max(box.y, Math.min(st.y, box.y + box.h));
      const dist = Math.hypot(st.x - cx, st.y - cy);
      const reach = st.halo + 6;
      if (dist < reach) score += (reach - dist) * reach * (st.key === self ? 10 : 4);
    }
    return score;
  }

  updateLabels(world, now, time) {
    const { width: W } = this.viewport;
    let count = 0;
    for (const ent of world.sessions.values()) if (ent.screen.visible) count++;
    // Label density follows the room each star gets on screen.
    const perStar = (W * this.viewport.height) / Math.max(1, count);
    const mode = W < 430 || perStar < 26000 ? 'minimal' : W < 720 || perStar < 150000 ? 'compact' : 'full';
    if (mode !== this.mode) {
      this.mode = mode;
      this.labelsEl.dataset.mode = mode;
      for (const label of this.labels.values()) label.dirty = true;
    }
    // Remove labels of vanished stars.
    for (const [key, label] of this.labels) {
      if (!world.sessions.has(key)) {
        label.el.remove();
        label.path.remove();
        this.labels.delete(key);
      }
    }
    const active = this.activeKey();
    const cardKey = this.cardEl.hidden ? null : this.cardKey;
    const list = [];
    this.stars.length = 0;
    for (const ent of world.sessions.values()) {
      const sc = ent.screen;
      if (!sc.visible) continue;
      this.stars.push({ key: ent.key, x: sc.x, y: sc.y, halo: sc.halo });
      const label = this.labelFor(ent);
      this.fillLabel(label, ent, now);
      list.push({ ent, label });
    }
    // Measure (read phase) before any positioning writes.
    for (const { label } of list) {
      if (label.dirty) {
        label.w = label.el.offsetWidth;
        label.h = label.el.offsetHeight;
        label.dirty = false;
      }
    }
    const rank = { waiting: 0, supernova: 1, working: 2, idle: 3 };
    // Stable priority order (never screen y, which flips as stars move and causes ping-pong).
    list.sort((a, b) => rank[a.label.status] - rank[b.label.status] || a.ent.order - b.ent.order || (a.ent.key < b.ent.key ? -1 : 1));
    this.order = list;
    this.placed.length = 0;
    const box = this.boxTmp;
    for (let index = 0; index < list.length; index++) {
      const { ent, label } = list[index];
      const sc = ent.screen;
      const d = sc.halo + 14;
      const w = label.w;
      const h = label.h;
      let best = -1;
      let bestScore = Infinity;
      let currentScore = Infinity;
      let conflict = false;
      for (let i = 0; i < CANDIDATES.length; i++) {
        const c = CANDIDATES[i];
        this.candidateBox(c, sc.x, sc.y, d, w, h, box);
        const s = this.scoreBox(box, ent.key, c.pref, index + 1);
        if (i === label.cand) {
          currentScore = s;
          conflict = this.placedOverlap(box) > 0;
        }
        if (s < bestScore) {
          bestScore = s;
          best = i;
        }
      }
      // Hysteresis: only move when clearly better and not too often – unless the current slot
      // collides with a higher-priority label, then yield right away.
      let cand = label.cand;
      if (cand < 0) cand = best;
      else if (
        best !== cand &&
        (conflict || time - label.switchedAt > SWITCH_HOLD) &&
        bestScore < currentScore - Math.max(300, currentScore * 0.3)
      ) {
        // Glide from where the label is drawn right now.
        label.fromX = label.x > -9000 ? label.x - sc.x : 0;
        label.fromY = label.y > -9000 ? label.y - sc.y : 0;
        label.animStart = time;
        label.switchedAt = time;
        cand = best;
      }
      label.cand = cand;
      const c = CANDIDATES[cand];
      this.candidateBox(c, sc.x, sc.y, d, w, h, box);
      let ox = box.x - sc.x;
      let oy = box.y - sc.y;
      const k = (time - label.animStart) / MOVE_TIME;
      if (k < 1) {
        const e = ease(Math.max(0, k));
        ox = label.fromX + (ox - label.fromX) * e;
        oy = label.fromY + (oy - label.fromY) * e;
      }
      const x = Math.round(sc.x + ox);
      const y = Math.round(sc.y + oy);
      this.placed.push({ x, y, w, h });
      const align = c.side === 'left' ? 'end' : c.side === 'right' ? 'start' : 'center';
      if (label.align !== align) {
        label.align = align;
        label.el.dataset.align = align;
      }
      if (label.x !== x || label.y !== y) {
        label.x = x;
        label.y = y;
        label.el.style.transform = `translate(${x}px, ${y}px)`;
      }
      const hiddenByCard = cardKey === ent.key && this.mode !== 'minimal';
      const opacity = hiddenByCard ? 0 : Math.round(Math.min(1, sc.alpha * (ent.life === 'dissolving' ? 1 : 1.15)) * 100) / 100;
      if (label.opacity !== opacity) {
        label.opacity = opacity;
        label.el.style.opacity = String(opacity);
        label.path.style.opacity = String(opacity);
        label.el.style.visibility = opacity <= 0.01 ? 'hidden' : '';
      }
      const focus = active === ent.key;
      if (label.focus !== focus) {
        label.focus = focus;
        label.el.classList.toggle('is-focus', focus);
        label.path.classList.toggle('is-focus', focus);
      }
      this.updateLeader(label, sc, x, y, w, h);
    }
  }

  updateLeader(label, sc, x, y, w, h) {
    // Closest point of the label box to the star, then an elbow for side labels.
    const px = Math.max(x, Math.min(sc.x, x + w));
    const py = Math.max(y + 7, Math.min(sc.y, y + h - 7));
    let d = '';
    const onSide = px === x || px === x + w;
    if (onSide && (sc.x < x || sc.x > x + w)) {
      const ex = px === x ? px - 9 : px + 9;
      const ey = py;
      const vx = ex - sc.x;
      const vy = ey - sc.y;
      const len = Math.hypot(vx, vy);
      if (len > sc.halo + 6) {
        const sx = sc.x + (vx / len) * (sc.halo + 3);
        const sy = sc.y + (vy / len) * (sc.halo + 3);
        const hy = Math.round(ey) + 0.5;
        d = `M${(Math.round(sx * 2) / 2).toFixed(1)} ${(Math.round(sy * 2) / 2).toFixed(1)}L${Math.round(ex) + 0.5} ${hy}L${px === x ? x : x + w} ${hy}`;
      }
    } else {
      const ey = sc.y < y ? y : y + h;
      const len = Math.abs(ey - sc.y);
      if (len > sc.halo + 6) {
        const lx = Math.round(sc.x) + 0.5;
        const sy = sc.y + Math.sign(ey - sc.y) * (sc.halo + 3);
        d = `M${lx} ${(Math.round(sy * 2) / 2).toFixed(1)}L${lx} ${ey}`;
      }
    }
    if (d !== label.d) {
      label.d = d;
      label.path.setAttribute('d', d || 'M0 0');
      label.path.style.display = d ? '' : 'none';
    }
  }

  updateCard(world, now) {
    let key = this.selectedKey;
    if (!key && this.hoverKey && this.clock - this.hoverSince > 0.18) key = this.hoverKey;
    const ent = key ? world.sessions.get(key) : null;
    if (!ent || !ent.screen.visible) {
      if (!this.cardEl.hidden) {
        this.cardEl.hidden = true;
        this.cardKey = null;
      }
      if (this.selectedKey && !ent) this.selectedKey = null;
      return;
    }
    const s = ent.data || {};
    const host = ent.host;
    const status = ent.nova ? 'supernova' : ent.status;
    if (this.cardKey !== key) {
      this.cardKey = key;
      this.cardEl.style.setProperty('--host', HEX.test(host.color) ? host.color : '#9fb3ff');
    }
    this.cardEl.dataset.status = status;
    setText(this.cardHost, host.label || host.id);
    setText(this.cardChip.lastChild, STATUS_TEXT[status]);
    this.cardChip.dataset.status = status;
    setText(this.cardTitle, this.titleCache.get(key) || sessionTitle(s));
    const stats = s.stats || {};
    const runningMs = Math.max(0, now - (Number(s.statusSince) || now));
    const workingMs = (Number(stats.workingMs) || 0) + (s.status === 'working' ? runningMs : 0);
    const waitingMs = (Number(stats.waitingMs) || 0) + (s.status === 'waiting' ? runningMs : 0);
    const rows = this.cardRows;
    setText(rows.session.dd, String(s.sessionId ?? ''));
    rows.session.dd.title = String(s.sessionId ?? '');
    setText(rows.since.dd, `${formatClock(Number(s.statusSince))} · ${formatSince(runningMs).replace(/^for /, '')}`);
    setText(rows.tasks.dd, `${formatNumber(stats.tasksCompleted || 0)} completed`);
    setText(rows.agents.dd, `${formatNumber(s.subAgentCount || 0)} active · max ${formatNumber(stats.peakSubAgents || 0)} · ${formatNumber(stats.subAgentsSpawned || 0)} total`);
    rows.agents.dd.title = 'active · peak · started in total';
    setText(rows.working.dd, formatDuration(workingMs));
    setText(rows.waiting.dd, formatDuration(waitingMs));
    const detail = typeof s.detail === 'string' && s.detail ? s.detail : '';
    setText(rows.detail.dd, detail);
    rows.detail.row.hidden = !detail;
    setText(rows.created.dd, formatClock(Number(s.createdAt)));
    setText(this.cardHint, this.selectedKey === key ? 'Pinned · Esc or a click on empty space closes it' : 'Click to pin');
    if (this.cardEl.hidden) {
      this.cardEl.hidden = false;
      this.panelsMeasuredAt = -1;
    }
    // Place beside the star on the side away from its label (desktop); bottom sheet on phones.
    const { width: W, height: H } = this.viewport;
    if (W < 640) {
      this.cardEl.classList.add('is-sheet');
      this.cardEl.style.transform = '';
      return;
    }
    this.cardEl.classList.remove('is-sheet');
    const cw = this.cardEl.offsetWidth;
    const ch = this.cardEl.offsetHeight;
    const sc = ent.screen;
    const gap = sc.halo + 22;
    const label = this.labels.get(key);
    const labelLeft = label && label.x + label.w / 2 < sc.x;
    let x = labelLeft ? sc.x + gap : sc.x - gap - cw;
    if (x < 12) x = sc.x + gap;
    if (x + cw > W - 12) x = sc.x - gap - cw;
    x = Math.max(12, Math.min(W - cw - 12, x));
    const y = Math.max(76, Math.min(H - ch - 12, sc.y - ch / 2));
    this.cardEl.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }
}
