// Agent Universe – network client.
//
// Server resolution: ?server= (host:port or full URL, persisted in localStorage "au.server";
// an empty ?server= resets it) → same origin when the page is served over http(s) → none
// (the HUD then explains how to open the dashboard). The WebSocket client reconnects with
// exponential backoff + jitter (1 s → 15 s), treats 45 s of silence as a dead link, ignores
// stale revisions and estimates the server clock offset from `serverTime`.

export const STORAGE_KEY = 'au.server';
const RETRY_MIN = 1000;
const RETRY_MAX = 15000;
const WATCHDOG_MS = 45000;
const PING_MS = 25000;

export function storageGet(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function storageSet(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* storage unavailable (private mode, blocked site data) */
  }
}

export function storageRemove(key) {
  try {
    window.localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

/** Parse "host:port", "http(s)://host:port/path" or "ws(s)://…" into WebSocket + HTTP URLs. */
export function parseServer(raw, loc = window.location) {
  let text = String(raw || '').trim();
  if (!text) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `${loc.protocol === 'https:' ? 'https' : 'http'}://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || !url.host) return null;
  const secure = url.protocol === 'https:' || url.protocol === 'wss:';
  let path = url.pathname || '/';
  if (!/\/ws$/.test(path)) path = `${path.replace(/\/+$/, '')}/ws`;
  const base = path.replace(/ws$/, '');
  return {
    ws: `${secure ? 'wss' : 'ws'}://${url.host}${path}`,
    http: `${secure ? 'https' : 'http'}://${url.host}${base}`,
    label: url.host,
  };
}

/**
 * @returns {{ws:string, http:string, label:string, source:'param'|'stored'|'origin'} |
 *           {error:'invalid', raw:string} | null}
 */
export function resolveServer(loc = window.location) {
  const params = new URLSearchParams(loc.search);
  if (params.has('server')) {
    const raw = (params.get('server') || '').trim();
    if (!raw) {
      storageRemove(STORAGE_KEY);
    } else {
      const parsed = parseServer(raw, loc);
      if (!parsed) return { error: 'invalid', raw };
      storageSet(STORAGE_KEY, raw);
      return { ...parsed, source: 'param' };
    }
  } else {
    const stored = storageGet(STORAGE_KEY);
    if (stored) {
      const parsed = parseServer(stored, loc);
      if (parsed) return { ...parsed, source: 'stored' };
    }
  }
  if (loc.protocol === 'http:' || loc.protocol === 'https:') {
    const wsUrl = new URL('ws', loc.href);
    wsUrl.protocol = loc.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl.search = '';
    wsUrl.hash = '';
    const httpUrl = new URL('.', loc.href);
    httpUrl.search = '';
    httpUrl.hash = '';
    return { ws: wsUrl.href, http: httpUrl.href, label: loc.host, source: 'origin' };
  }
  return null;
}

/**
 * Live data source. Emits onMessage(msg, {snapshot}) for state messages and onStatus(status)
 * with status.state in 'connecting' | 'live' | 'retry'.
 */
export class NetSource {
  constructor(endpoint, { onMessage, onStatus } = {}) {
    this.kind = 'live';
    this.endpoint = endpoint;
    this.onMessage = onMessage || (() => {});
    this.onStatus = onStatus || (() => {});
    this.socket = null;
    this.attempt = 0;
    this.state = 'idle';
    this.retryAt = 0;
    this.lastRev = -1;
    this.snapshotPending = true;
    this.offset = 0;
    this.samples = [];
    this.stopped = true;
    this.watchdog = 0;
    this.retryTimer = 0;
    this.pingTimer = 0;
    this.lastMessageAt = 0;
    this.everConnected = false;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.watchdog);
    clearTimeout(this.retryTimer);
    clearInterval(this.pingTimer);
    const ws = this.socket;
    this.socket = null;
    if (ws) {
      try {
        ws.close(1000, 'stop');
      } catch {
        /* ignore */
      }
    }
    this.setState('idle');
  }

  status() {
    return { state: this.state, retryAt: this.retryAt, label: this.endpoint.label, attempt: this.attempt, kind: 'live' };
  }

  setState(state) {
    this.state = state;
    this.onStatus(this.status());
  }

  connect() {
    if (this.stopped) return;
    clearTimeout(this.retryTimer);
    this.setState('connecting');
    let ws;
    try {
      ws = new WebSocket(this.endpoint.ws);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.socket = ws;
    this.snapshotPending = true;
    this.armWatchdog();
    ws.addEventListener('open', () => {
      if (this.socket !== ws) return;
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (this.socket === ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send('{"type":"ping"}');
          } catch {
            /* ignore */
          }
        }
      }, PING_MS);
    });
    ws.addEventListener('message', (event) => {
      if (this.socket !== ws) return;
      this.handle(event.data);
    });
    ws.addEventListener('close', () => {
      if (this.socket !== ws) return;
      this.socket = null;
      clearInterval(this.pingTimer);
      if (!this.stopped) this.scheduleRetry();
    });
    ws.addEventListener('error', () => {
      /* a close event follows */
    });
  }

  handle(data) {
    this.armWatchdog();
    this.lastMessageAt = Date.now();
    if (typeof data !== 'string' || data.length > 4 * 1024 * 1024) return;
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (Number.isFinite(msg.serverTime)) this.sampleClock(msg.serverTime);
    if (msg.type !== 'state' || !Array.isArray(msg.sessions)) return;
    const snapshot = this.snapshotPending;
    const rev = Number(msg.rev);
    if (!snapshot && Number.isFinite(rev) && rev < this.lastRev) return; // stale
    this.snapshotPending = false;
    if (Number.isFinite(rev)) this.lastRev = rev;
    this.attempt = 0;
    this.everConnected = true;
    if (this.state !== 'live') this.setState('live');
    this.onMessage(msg, { snapshot });
  }

  sampleClock(serverTime) {
    // Network latency only ever makes the sample smaller than the true offset: keep the max of
    // a short window so the estimate follows slow clock adjustments.
    this.samples.push(serverTime - Date.now());
    if (this.samples.length > 8) this.samples.shift();
    this.offset = Math.max(...this.samples);
  }

  armWatchdog() {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      const ws = this.socket;
      this.socket = null;
      clearInterval(this.pingTimer);
      if (ws) {
        try {
          ws.close(4000, 'watchdog');
        } catch {
          /* ignore */
        }
      }
      if (!this.stopped) this.scheduleRetry();
    }, WATCHDOG_MS);
  }

  scheduleRetry() {
    clearTimeout(this.watchdog);
    clearTimeout(this.retryTimer);
    const base = Math.min(RETRY_MAX, RETRY_MIN * 2 ** this.attempt);
    this.attempt = Math.min(this.attempt + 1, 10);
    const delay = Math.round(Math.min(RETRY_MAX, Math.max(RETRY_MIN * 0.8, base * (0.7 + Math.random() * 0.6))));
    this.retryAt = Date.now() + delay;
    this.setState('retry');
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  /** Reconnect immediately (e.g. after the tab becomes visible again or the user asks). */
  retryNow() {
    if (this.stopped || this.state === 'live' || this.state === 'connecting') return;
    this.attempt = 0;
    this.connect();
  }

  serverNow() {
    return Date.now() + this.offset;
  }
}
