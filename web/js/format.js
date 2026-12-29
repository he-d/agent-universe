// Agent Universe – UI text and number/time formatting for the HUD.

export const STATUS_TEXT = Object.freeze({
  idle: 'Idle',
  working: 'Working',
  waiting: 'Waiting for input',
  supernova: 'Supernova',
});

export const STATUS_SHORT = Object.freeze({
  idle: 'Idle',
  working: 'Working',
  waiting: 'Waiting',
  supernova: 'Supernova',
});

const numberFormat = new Intl.NumberFormat('en-US');
const clockFormat = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dateFormat = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export function formatNumber(n) {
  return numberFormat.format(Math.max(0, Math.round(Number(n) || 0)));
}

export function plural(n, one, many) {
  return `${formatNumber(n)} ${n === 1 ? one : many}`;
}

/** Compact duration: "12 s", "4 min", "1 h 12 min", "3 d 4 h". */
export function formatDuration(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

/** "for 4 min" (coarse: seconds are shown in 5 s steps to keep labels calm). */
export function formatSince(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `for ${Math.floor(s / 5) * 5} s`;
  return `for ${formatDuration(ms)}`;
}

/** "12 s ago", "4 min ago", "now". */
export function formatAgo(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 5) return 'now';
  if (s < 60) return `${s} s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

export function formatClock(ms) {
  if (!Number.isFinite(ms)) return '–';
  const today = new Date();
  const date = new Date(ms);
  return date.toDateString() === today.toDateString() ? clockFormat.format(date) : dateFormat.format(date);
}

/** Short, readable session id: UUID-like ids → first 6 hex chars, long ids → tail. */
export function shortId(id) {
  const text = String(id || '');
  if (/^[0-9a-f]{8}-?[0-9a-f]{4}/i.test(text)) return text.slice(0, 6).toLowerCase();
  if (text.length <= 18) return text;
  return `…${text.slice(-10)}`;
}

/** Title shown on a star: title, else a short id; `withId` appends the short id (collisions). */
export function sessionTitle(session, withId = false) {
  const title = session && typeof session.title === 'string' && session.title.trim() ? session.title.trim() : '';
  const sid = shortId(session && session.sessionId);
  if (!title) return sid;
  return withId ? `${title} · ${sid}` : title;
}

/** One-line description of a server event. */
export function eventText(ev) {
  switch (ev.kind) {
    case 'host':
      return 'new host joined';
    case 'join':
      return 'session started';
    case 'status':
      if (ev.to === 'working') return ev.from === 'waiting' ? 'resumed work' : 'is working';
      if (ev.to === 'waiting') return 'is waiting for input';
      return 'is idle';
    case 'agents': {
      const to = Number(ev.to) || 0;
      const from = Number(ev.from) || 0;
      if (to > from) return `${plural(to - from, 'sub-agent', 'sub-agents')} started (${formatNumber(to)})`;
      if (to === 0) return 'all sub-agents finished';
      return `${plural(from - to, 'sub-agent', 'sub-agents')} finished (${formatNumber(to)})`;
    }
    case 'nova':
      return 'task completed – supernova';
    case 'leave':
      return ev.reason === 'expired' ? 'session expired' : 'session ended';
    default:
      return 'event';
  }
}
