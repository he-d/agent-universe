#!/usr/bin/env python3
"""Agent Universe – lightweight broker for the dashboard of your coding-agent sessions.

Dev machines report the status of their agent sessions via HTTP POST. The service keeps the whole
state in memory, pushes it to all dashboards over WebSocket and serves the static files from web/.
Standard library only, Python 3.9 or newer.
"""

import asyncio
import base64
import binascii
import collections
import colorsys
import email.utils
import errno
import gzip
import hashlib
import hmac
import ipaddress
import json
import logging
import math
import os
import random
import re
import signal
import socket
import stat
import struct
import sys
import tempfile
import time
import zlib
from pathlib import Path
from urllib.parse import unquote, urlsplit

__version__ = "1.0.0"

ROOT = Path(__file__).resolve().parent
LOG = logging.getLogger("agent-universe")

DEFAULT_PORT = 8090
MAX_BODY = 64 * 1024                 # POST body and WebSocket message limit
MAX_BATCH = 64
MAX_SESSIONS = 256
MAX_HOSTS = 64
MAX_EVENTS = 1024                    # events buffered between two broadcasts
MAX_HOSTS_FILE = 1024 * 1024
HEADER_LIMIT = 16 * 1024
HEADER_COUNT_LIMIT = 100
REQUESTS_PER_CONNECTION = 1000
STATIC_MAX_FILE = 8 * 1024 * 1024
STATIC_CACHE_FILE = 1024 * 1024      # larger files are served but not cached
STATIC_CACHE_TOTAL = 8 * 1024 * 1024
GZIP_MIN_SIZE = 256
HUE_CANDIDATES = 48
HUE_LIGHTNESS_WEIGHT = 0.5           # OKLab L difference counts half (see oklab_distance)
HUE_MEMORY_MS = 7 * 24 * 3600 * 1000  # idle hosts older than this no longer block hues
HOST_SATURATION, HOST_LIGHTNESS = 0.85, 0.62
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
SERVER_NAME = "Agent-Universe"
JSON_TYPE = "application/json; charset=utf-8"
CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
       "connect-src 'self' ws: wss: http: https:; font-src 'self'; object-src 'none'; base-uri 'none'; "
       "form-action 'none'")
LOG_LEVELS = {"debug": logging.DEBUG, "info": logging.INFO, "warning": logging.WARNING}

MSG_HOST = ("Unknown host name. Open the dashboard via the IP address of the server or add the name "
            "to AU_ALLOWED_HOSTS.")
MSG_ORIGIN = "Requests from this origin are not allowed. Add it to AU_ALLOWED_ORIGINS if needed."
MSG_METHOD = "This HTTP method is not supported here."
MSG_NOT_FOUND = "Not found."

STATUS_ALIASES = {}
for _status, _aliases in (
        ("idle", "idle ready online"),
        ("working", "working busy running thinking"),
        ("waiting", "waiting input needs_input needs-input blocked permission question"),
        ("supernova", "supernova done finished complete completed"),
        ("offline", "offline ended closed exit stopped gone")):
    for _alias in _aliases.split():
        STATUS_ALIASES[_alias] = _status


# --------------------------------------------------------------------------------------- validation

class ValidationError(ValueError):
    """Invalid client input. The message is returned to the client."""


class CapacityError(Exception):
    """Applying an update would exceed the session or host limit."""


class ConfigError(Exception):
    """Invalid configuration. The message is printed at startup."""


CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f-\x9f]")
SURROGATES = re.compile(r"[\ud800-\udfff]")


def clean_text(value, field, maximum, required=False):
    """Trim and validate a text field; returns the trimmed string."""
    if not isinstance(value, str):
        raise ValidationError(f"{field} must be a string.")
    value = value.strip()
    if required and not value:
        raise ValidationError(f"{field} must not be empty.")
    if len(value) > maximum:
        raise ValidationError(f"{field} must be at most {maximum} characters long.")
    if CONTROL_CHARS.search(value):
        raise ValidationError(f"{field} must not contain control characters.")
    if SURROGATES.search(value):
        raise ValidationError(f"{field} contains invalid Unicode characters.")
    return value


def optional_text(item, field, maximum):
    """None = field omitted (keep the old value), "" = clear. JSON null also clears."""
    if field not in item:
        return None
    if item[field] is None:
        return ""
    return clean_text(item[field], field, maximum)


class Update:
    """One validated ingest item. None in an optional attribute means "omitted, keep the old value"."""
    __slots__ = ("host_id", "session_id", "status", "sub_agents", "title", "detail", "host_label")


def parse_update(item):
    if not isinstance(item, dict):
        raise ValidationError("Each entry must be a JSON object.")
    update = Update()
    for field, attribute in (("hostId", "host_id"), ("sessionId", "session_id")):
        if item.get(field) is None:
            raise ValidationError(f"{field} is missing.")
        setattr(update, attribute, clean_text(item[field], field, 64, required=True))
    status = item.get("status")
    if status is None:
        raise ValidationError("status is missing.")
    if not isinstance(status, str):
        raise ValidationError("status must be a string.")
    update.status = STATUS_ALIASES.get(status.strip().lower())
    if update.status is None:
        raise ValidationError("Unknown status. Allowed values are idle, working, waiting, supernova and offline.")
    count = item.get("subAgentCount")
    if count is not None and (type(count) is not int or not 0 <= count <= 999):
        raise ValidationError("subAgentCount must be an integer from 0 to 999.")
    update.sub_agents = count
    update.title = optional_text(item, "title", 80)
    update.detail = optional_text(item, "detail", 120)
    update.host_label = optional_text(item, "hostLabel", 40)
    return update


def parse_payload(data):
    """Validate an ingest body (object or list of objects) completely before anything is applied."""
    if isinstance(data, dict):
        return [parse_update(data)]
    if not isinstance(data, list):
        raise ValidationError("Expected a JSON object or a list of objects.")
    if len(data) > MAX_BATCH:
        raise ValidationError(f"A list may contain at most {MAX_BATCH} entries.")
    updates = []
    for index, item in enumerate(data, 1):
        try:
            updates.append(parse_update(item))
        except ValidationError as exc:
            raise ValidationError(f"Entry {index}: {exc}") from None
    return updates


def decode_json(raw):
    def reject_constant(name):
        raise ValueError(name)
    try:
        return json.loads(raw, parse_constant=reject_constant)
    except (ValueError, RecursionError):  # includes JSONDecodeError and UnicodeDecodeError
        raise ValidationError("The body must be a valid JSON document (UTF-8).") from None


def encode_json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")


# --------------------------------------------------------------------------------------- state

def wall_clock_ms():
    return int(time.time() * 1000)


def srgb_to_linear(channel):
    return channel / 12.92 if channel <= 0.04045 else ((channel + 0.055) / 1.055) ** 2.4


def host_oklab(hue):
    """OKLab (L, a, b) of the host base colour HSL(hue, 85 %, 62 %), see bottosson.github.io/posts/oklab."""
    red, green, blue = (srgb_to_linear(channel) for channel in
                        colorsys.hls_to_rgb((hue % 360.0) / 360.0, HOST_LIGHTNESS, HOST_SATURATION))
    l = (0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue) ** (1 / 3)
    m = (0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue) ** (1 / 3)
    s = (0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue) ** (1 / 3)
    return (0.2104542553 * l + 0.7936177850 * m - 0.0040720033 * s,
            1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
            0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s)


def oklab_distance(first, second):
    """Euclidean OKLab distance; lightness counts half because star brightness varies per session."""
    return math.sqrt((HUE_LIGHTNESS_WEIGHT * (first[0] - second[0])) ** 2
                     + (first[1] - second[1]) ** 2 + (first[2] - second[2]) ** 2)


def color_distance(first_hue, second_hue):
    return oklab_distance(host_oklab(first_hue), host_oklab(second_hue))


def pick_hue(existing, rng, candidates=HUE_CANDIDATES):
    """Draw random candidate hues and keep the one whose base colour is perceptually farthest
    (OKLab) from the colours of the given existing hues."""
    references = [host_oklab(hue) for hue in existing]
    best_hue, best_gap = 0.0, -1.0
    for _ in range(candidates):
        hue = rng.uniform(0.0, 360.0)
        colour = host_oklab(hue)
        gap = min((oklab_distance(colour, other) for other in references), default=math.inf)
        if gap > best_gap:
            best_hue, best_gap = hue, gap
    return round(best_hue, 1) % 360.0


def hue_to_hex(hue):
    red, green, blue = colorsys.hls_to_rgb(hue / 360.0, HOST_LIGHTNESS, HOST_SATURATION)
    return "#{:02x}{:02x}{:02x}".format(round(red * 255), round(green * 255), round(blue * 255))


class Host:
    __slots__ = ("id", "label", "hue", "color", "first_seen", "last_seen", "session_count", "order")

    def __init__(self, host_id, label, hue, first_seen, last_seen, order=0):
        self.id, self.label, self.hue, self.color = host_id, label, hue, hue_to_hex(hue)
        self.first_seen, self.last_seen = first_seen, last_seen
        self.session_count, self.order = 0, order

    def to_json(self):
        return {"id": self.id, "label": self.label, "hue": self.hue, "color": self.color,
                "firstSeen": self.first_seen, "lastSeen": self.last_seen, "sessionCount": self.session_count}

    def record(self):
        return {"id": self.id, "label": self.label, "hue": self.hue,
                "firstSeen": self.first_seen, "lastSeen": self.last_seen}


class Session:
    __slots__ = ("host_id", "session_id", "title", "detail", "status", "sub_agents", "seed", "created_at",
                 "updated_at", "status_since", "nova_count", "last_nova_at", "peak_sub_agents",
                 "sub_agents_spawned", "working_ms", "waiting_ms", "order")

    def __init__(self, host_id, session_id, now, order):
        self.host_id, self.session_id, self.order = host_id, session_id, order
        self.seed = zlib.crc32((host_id + "\0" + session_id).encode("utf-8"))
        self.title = self.detail = self.last_nova_at = None
        self.status, self.sub_agents = "idle", 0
        self.created_at = self.updated_at = self.status_since = now
        self.nova_count = self.peak_sub_agents = self.sub_agents_spawned = self.working_ms = self.waiting_ms = 0

    def to_json(self):
        return {"hostId": self.host_id, "sessionId": self.session_id, "title": self.title, "detail": self.detail,
                "status": self.status, "subAgentCount": self.sub_agents, "seed": self.seed,
                "createdAt": self.created_at, "updatedAt": self.updated_at, "statusSince": self.status_since,
                "novaCount": self.nova_count, "lastNovaAt": self.last_nova_at,
                "stats": {"tasksCompleted": self.nova_count, "peakSubAgents": self.peak_sub_agents,
                          "subAgentsSpawned": self.sub_agents_spawned, "workingMs": self.working_ms,
                          "waitingMs": self.waiting_ms}}


class Universe:
    """The world state: hosts, sessions and pending events. Socket-free, the clock is injectable."""

    def __init__(self, data_file=None, session_ttl=21600, clock=None, rng=None,
                 max_sessions=MAX_SESSIONS, max_hosts=MAX_HOSTS):
        self.data_file = Path(data_file) if data_file else None
        self.ttl_ms = int(round(session_ttl * 1000))  # 0 = sessions never expire
        self.clock = clock or wall_clock_ms
        self.rng = rng or random.Random()
        self.max_sessions, self.max_hosts = max_sessions, max_hosts
        self.hosts = {}
        self.sessions = {}
        self.events = collections.deque(maxlen=MAX_EVENTS)
        self.rev = 0
        self.host_writes = 0
        self.listener = None  # called after every change, the server schedules a broadcast
        self._host_seq = self._session_seq = 0
        self._load_hosts()

    # -- read side ----------------------------------------------------------------------------------
    def ordered_hosts(self):
        return sorted(self.hosts.values(), key=lambda host: (host.first_seen, host.order))

    def ordered_sessions(self):
        hosts = self.hosts
        return sorted(self.sessions.values(), key=lambda s: (
            hosts[s.host_id].first_seen, hosts[s.host_id].order, s.created_at, s.order))

    def state(self, events=()):
        return {"type": "state", "rev": self.rev, "serverTime": self.clock(),
                "hosts": [host.to_json() for host in self.ordered_hosts()],
                "sessions": [session.to_json() for session in self.ordered_sessions()],
                "events": list(events)}

    def take_events(self):
        events = list(self.events)
        self.events.clear()
        return events

    def active_hosts(self):
        return sum(1 for host in self.hosts.values() if host.session_count)

    def hue_references(self, now):
        """Hues a new host must stay away from: hosts with sessions or seen within the last 7 days.
        Older idle hosts are unlikely to be on screen together with the new one."""
        return [host.hue for host in self.hosts.values()
                if host.session_count or now - host.last_seen <= HUE_MEMORY_MS]

    # -- write side ---------------------------------------------------------------------------------
    def apply(self, updates):
        """Apply validated updates all-or-nothing. Returns the number of accepted updates."""
        now = self.clock()
        self._check_capacity(updates, now)
        changed = persist = False
        for update in updates:
            item_changed, item_persist = self._apply_one(update, now)
            changed, persist = changed or item_changed, persist or item_persist
        if persist:
            self._save_hosts()
        if changed:
            self._changed()
        return len(updates)

    def sweep(self, now=None):
        """Remove sessions without updates for longer than the TTL. Returns the number removed."""
        if not self.ttl_ms:
            return 0
        now = self.clock() if now is None else now
        expired = [s for s in self.sessions.values() if now - s.updated_at >= self.ttl_ms]
        for session in expired:
            self._remove_session(session, "expired", now)
        if expired:
            self._changed()
        return len(expired)

    def _changed(self):
        self.rev += 1
        if self.listener is not None:
            self.listener()

    def _emit(self, kind, session_or_host_id, now, **fields):
        if isinstance(session_or_host_id, Session):
            event = {"kind": kind, "hostId": session_or_host_id.host_id, "sessionId": session_or_host_id.session_id}
        else:
            event = {"kind": kind, "hostId": session_or_host_id}
        event.update(fields)
        event["at"] = now
        self.events.append(event)

    def _check_capacity(self, updates, now):
        """Simulate the batch on keys and counters only, so a rejected batch changes nothing."""
        sessions = set(self.sessions)
        counts = {host_id: host.session_count for host_id, host in self.hosts.items()}
        seen = {host_id: (host.last_seen, host.order) for host_id, host in self.hosts.items()}
        host_seq = self._host_seq
        for update in updates:
            key = (update.host_id, update.session_id)
            if update.status == "offline":
                if key in sessions:
                    sessions.discard(key)
                    counts[update.host_id] -= 1
                    seen[update.host_id] = (now, seen[update.host_id][1])
                continue
            if update.host_id not in counts:
                if len(counts) >= self.max_hosts:
                    idle = [host_id for host_id, count in counts.items() if count == 0]
                    if not idle:
                        raise CapacityError(f"Too many hosts with active sessions (at most {self.max_hosts}).")
                    victim = min(idle, key=seen.__getitem__)
                    del counts[victim], seen[victim]
                host_seq += 1
                counts[update.host_id] = 0
                seen[update.host_id] = (now, host_seq)
            else:
                seen[update.host_id] = (now, seen[update.host_id][1])
            if key not in sessions:
                if len(sessions) >= self.max_sessions:
                    raise CapacityError(f"Too many sessions (at most {self.max_sessions}). "
                                        "Sign off finished sessions with status offline.")
                sessions.add(key)
                counts[update.host_id] += 1

    def _apply_one(self, update, now):
        """Returns (state changed, hosts file must be written)."""
        session = self.sessions.get((update.host_id, update.session_id))
        if update.status == "offline":
            if session is None:
                return False, False
            self._remove_session(session, "offline", now)
            self.hosts[update.host_id].last_seen = now
            return True, False
        persist = False
        host = self.hosts.get(update.host_id)
        if host is None:
            host = self._register_host(update.host_id, now)
            persist = True
        host.last_seen = now
        if update.host_label is not None and (update.host_label or host.id) != host.label:
            host.label = update.host_label or host.id
            persist = True
        if session is None:
            self._create_session(update, host, now)
        else:
            self._update_session(session, update, now)
        return True, persist

    def _register_host(self, host_id, now):
        if len(self.hosts) >= self.max_hosts:
            idle = [host for host in self.hosts.values() if host.session_count == 0]
            if not idle:
                raise CapacityError(f"Too many hosts with active sessions (at most {self.max_hosts}).")
            victim = min(idle, key=lambda host: (host.last_seen, host.order))
            del self.hosts[victim.id]
            LOG.info("Host %s was forgotten to make room for %s.", victim.id, host_id)
        self._host_seq += 1
        host = Host(host_id, host_id, pick_hue(self.hue_references(now), self.rng), now, now, self._host_seq)
        self.hosts[host_id] = host
        self._emit("host", host_id, now)
        LOG.info("New host %s with hue %.1f°.", host_id, host.hue)
        return host

    def _create_session(self, update, host, now):
        self._session_seq += 1
        session = Session(update.host_id, update.session_id, now, self._session_seq)
        session.title, session.detail = update.title or None, update.detail or None
        session.status = "idle" if update.status == "supernova" else update.status
        count = update.sub_agents or 0
        session.sub_agents = session.peak_sub_agents = session.sub_agents_spawned = count
        self.sessions[(update.host_id, update.session_id)] = session
        host.session_count += 1
        self._emit("join", session, now)
        if update.status == "supernova":
            self._nova(session, now)
        LOG.debug("New session %s/%s.", update.host_id, update.session_id)

    def _update_session(self, session, update, now):
        session.updated_at = now
        if update.title is not None:
            session.title = update.title or None
        if update.detail is not None:
            session.detail = update.detail or None
        if update.status == "supernova":
            # A finished task: the star collapses and is reborn idle. The nova event stands for the
            # implied status and sub-agent changes, so no separate status/agents events are emitted.
            self._set_status(session, "idle", now, emit=False)
            session.status_since = now
            self._set_agents(session, update.sub_agents or 0, now, emit=False)
            self._nova(session, now)
            return
        self._set_status(session, update.status, now, emit=True)
        if update.sub_agents is not None:
            self._set_agents(session, update.sub_agents, now, emit=True)

    def _set_status(self, session, status, now, emit):
        if status == session.status:
            return
        elapsed = max(0, now - session.status_since)
        if session.status == "working":
            session.working_ms += elapsed
        elif session.status == "waiting":
            session.waiting_ms += elapsed
        if emit:
            self._emit("status", session, now, **{"from": session.status, "to": status})
        session.status, session.status_since = status, now

    def _set_agents(self, session, count, now, emit):
        if count == session.sub_agents:
            return
        if emit:
            self._emit("agents", session, now, **{"from": session.sub_agents, "to": count})
        if count > session.sub_agents:
            session.sub_agents_spawned += count - session.sub_agents
        session.sub_agents = count
        session.peak_sub_agents = max(session.peak_sub_agents, count)

    def _nova(self, session, now):
        session.nova_count += 1
        session.last_nova_at = now
        self._emit("nova", session, now, novaCount=session.nova_count)

    def _remove_session(self, session, reason, now):
        del self.sessions[(session.host_id, session.session_id)]
        host = self.hosts.get(session.host_id)
        if host is not None:
            host.session_count -= 1
        self._emit("leave", session, now, reason=reason)
        LOG.debug("Session %s/%s removed (%s).", session.host_id, session.session_id, reason)

    # -- persistence --------------------------------------------------------------------------------
    def _load_hosts(self):
        path = self.data_file
        if path is None:
            return
        try:
            with open(path, "rb") as handle:
                raw = handle.read(MAX_HOSTS_FILE + 1)
        except FileNotFoundError:
            return
        except OSError as exc:
            self._quarantine(f"unreadable ({exc.strerror or exc})")
            return
        try:
            if len(raw) > MAX_HOSTS_FILE:
                raise ValueError("too large")
            data = json.loads(raw)
            records = data.get("hosts") if isinstance(data, dict) else None
            if not isinstance(records, list):
                raise ValueError("no host list")
        except (ValueError, RecursionError):
            self._quarantine("corrupt (not valid JSON with a host list)")
            return
        now, hosts, skipped = self.clock(), {}, 0
        for index, record in enumerate(records):
            try:
                host = self._host_from_record(record, now)
            except (ValueError, TypeError):
                skipped += 1
                continue
            if host.id in hosts:
                skipped += 1
                continue
            host.order = index  # file order breaks ties until the final numbering below
            hosts[host.id] = host
        if skipped:
            LOG.warning("Skipped %d invalid entries in the hosts file %s.", skipped, path)
        newest = sorted(hosts.values(), key=lambda host: host.last_seen, reverse=True)[:self.max_hosts]
        for host in sorted(newest, key=lambda host: (host.first_seen, host.order)):
            self._host_seq += 1
            host.order = self._host_seq
            self.hosts[host.id] = host

    @staticmethod
    def _host_from_record(record, now):
        if not isinstance(record, dict):
            raise ValueError("not an object")
        host_id = clean_text(record.get("id"), "id", 64, required=True)
        label = clean_text(record.get("label") or "", "label", 40) or host_id
        hue = record.get("hue")
        if type(hue) not in (int, float) or not 0 <= hue <= 360:
            raise ValueError("invalid hue")
        first_seen = record.get("firstSeen", now)
        last_seen = record.get("lastSeen", first_seen)
        if type(first_seen) is not int or type(last_seen) is not int or min(first_seen, last_seen) < 0:
            raise ValueError("invalid timestamp")
        return Host(host_id, label, round(float(hue), 1) % 360.0, first_seen, last_seen)

    def _quarantine(self, reason):
        path = self.data_file
        stamp = time.strftime("%Y%m%d-%H%M%S")
        target, suffix = path.with_name(f"{path.name}.corrupt-{stamp}"), 1
        while target.exists():
            target, suffix = path.with_name(f"{path.name}.corrupt-{stamp}-{suffix}"), suffix + 1
        try:
            os.replace(path, target)
        except OSError as exc:
            LOG.warning("The hosts file %s is %s and could not be renamed (%s). "
                        "Agent Universe starts with an empty host list.", path, reason, exc.strerror or exc)
        else:
            LOG.warning("The hosts file %s is %s. It was moved to %s; Agent Universe starts with an "
                        "empty host list and assigns new host colours.", path, reason, target.name)

    def _save_hosts(self):
        """Write the host list atomically (temporary file + os.replace). Never raises."""
        path = self.data_file
        if path is None:
            return
        payload = {"version": 1, "hosts": [host.record() for host in self.ordered_hosts()]}
        raw = (json.dumps(payload, ensure_ascii=False, indent=1) + "\n").encode("utf-8")
        temporary = None
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            descriptor, temporary = tempfile.mkstemp(prefix=".hosts-", suffix=".tmp", dir=str(path.parent))
            with os.fdopen(descriptor, "wb") as handle:
                handle.write(raw)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, path)
            temporary = None
            self.host_writes += 1
            if os.name == "posix":
                directory = os.open(str(path.parent), os.O_RDONLY)
                try:
                    os.fsync(directory)
                except OSError:
                    pass  # some filesystems do not support directory fsync
                finally:
                    os.close(directory)
        except OSError as exc:
            LOG.warning("The hosts file %s could not be saved: %s", path, exc.strerror or exc)
        finally:
            if temporary is not None:
                try:
                    os.unlink(temporary)
                except OSError:
                    pass


# --------------------------------------------------------------------------------------- network policy

def is_local_hostname(hostname):
    """localhost, non-global IP literals, single-label names and typical home-network suffixes."""
    name = hostname.strip().lower().rstrip(".")
    if name.startswith("[") and name.endswith("]"):
        name = name[1:-1]
    if not name:
        return False
    if name == "localhost" or name.endswith(".localhost"):
        return True
    try:
        return not ipaddress.ip_address(name).is_global
    except ValueError:
        pass
    return "." not in name or name.endswith((".local", ".lan", ".home.arpa", ".internal"))


def host_header_name(value):
    """Lowercased hostname of a Host header value, or None if it is malformed."""
    try:
        parts = urlsplit("http://" + value.strip())
        hostname = parts.hostname
        parts.port  # raises ValueError for an invalid port
    except ValueError:
        return None
    if not hostname or parts.username is not None or parts.path or parts.query or parts.fragment:
        return None
    return hostname.rstrip(".")


def split_list(value):
    return tuple(item.strip() for item in (value or "").split(",") if item.strip())


class AccessPolicy:
    """Host-header guard (DNS rebinding) and CORS origin rules."""

    def __init__(self, allowed_hosts=(), allowed_origins=()):
        hosts = set()
        for entry in allowed_hosts:
            hosts.add("*" if entry.strip() == "*" else (host_header_name(entry) or entry.strip().lower()))
        self.any_host = "*" in hosts
        self.hosts = hosts - {"*"}
        self.origins = {entry.strip().lower().rstrip("/") for entry in allowed_origins if entry.strip()}
        self.any_origin = "*" in self.origins

    def host_allowed(self, host_header):
        if host_header is None:  # HTTP/1.0 without Host: not a browser, no rebinding risk
            return True
        if self.any_host:
            return True
        hostname = host_header_name(host_header)
        return hostname is not None and (hostname in self.hosts or is_local_hostname(hostname))

    def origin_allowed(self, origin, host_header=None):
        if origin is None:  # curl, scripts and other non-browser clients
            return True
        value = origin.strip().lower().rstrip("/")
        if self.any_origin or value in self.origins:
            return True
        if value in ("null", "file://"):
            return "null" in self.origins
        try:
            parts = urlsplit(value)
            hostname = parts.hostname
        except ValueError:
            return False
        if parts.scheme not in ("http", "https") or not hostname:
            return False
        if is_local_hostname(hostname):
            return True
        # Same origin as the page this server delivered under an explicitly allowed host name.
        return bool(host_header) and parts.netloc == host_header.strip().lower() \
            and host_header_name(host_header) in self.hosts


class RateLimiter:
    """Token bucket per client IP."""

    def __init__(self, rate, burst, clock=time.monotonic, max_entries=4096):
        self.rate, self.burst, self.clock, self.max_entries = float(rate), float(burst), clock, max_entries
        self.buckets = {}

    def allow(self, key):
        now = self.clock()
        tokens, last = self.buckets.get(key, (self.burst, now))
        tokens = min(self.burst, tokens + (now - last) * self.rate)
        allowed = tokens >= 1.0
        self.buckets[key] = (tokens - 1.0 if allowed else tokens, now)
        if len(self.buckets) > self.max_entries:
            refill = self.burst / self.rate if self.rate else float("inf")
            self.buckets = {k: v for k, v in self.buckets.items() if now - v[1] < refill}
            if len(self.buckets) > self.max_entries:
                self.buckets = {key: self.buckets[key]}
        return allowed


# --------------------------------------------------------------------------------------- static files

MIME_TYPES = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
    ".webp": "image/webp", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8",
    ".map": "application/json; charset=utf-8", ".woff2": "font/woff2",
}
TEXT_EXTENSIONS = {".html", ".js", ".mjs", ".css", ".json", ".svg", ".txt", ".map"}
RESERVED_NAMES = re.compile(r"(?i)(con|prn|aux|nul|com\d|lpt\d)(\..*)?\Z")  # Windows device names


class StaticFile:
    __slots__ = ("mtime", "size", "body", "gzipped", "content_type", "etag", "html", "text")


class StaticFiles:
    """Files below the web root with an explicit MIME map and a small mtime/size validated cache."""

    def __init__(self, root):
        self.root = Path(root)
        self._real_root = None
        self.cache = collections.OrderedDict()
        self.cache_bytes = 0

    def real_root(self):
        if self._real_root is None:
            try:
                root = self.root.resolve(strict=True)
                if root.is_dir():
                    self._real_root = root
            except (OSError, RuntimeError):
                pass
        return self._real_root

    def locate(self, raw_path):
        """Map a request path to a regular file inside the web root, or return None."""
        root = self.real_root()
        if root is None:
            return None
        try:
            path = unquote(raw_path, errors="strict")
        except UnicodeDecodeError:
            return None
        if path.endswith("/"):
            path += "index.html"
        segments = path.split("/")[1:]
        for segment in segments:
            if (not segment or segment[0] == "." or segment[-1] in ". " or "\\" in segment or ":" in segment
                    or CONTROL_CHARS.search(segment) or RESERVED_NAMES.match(segment)):
                return None
        extension = os.path.splitext(segments[-1])[1].lower()
        if extension not in MIME_TYPES:
            return None
        try:
            real = root.joinpath(*segments).resolve(strict=True)
            info = real.stat()
        except (OSError, RuntimeError, ValueError):
            return None
        if root not in real.parents or not stat.S_ISREG(info.st_mode) or info.st_size > STATIC_MAX_FILE:
            return None
        return real, info, extension

    def get(self, raw_path):
        found = self.locate(raw_path)
        if found is None:
            return None
        real, info, extension = found
        key = str(real)
        entry = self.cache.get(key)
        if entry is not None:
            if entry.mtime == info.st_mtime_ns and entry.size == info.st_size:
                self.cache.move_to_end(key)
                return entry
            self.cache_bytes -= len(self.cache.pop(key).body) + len(entry.gzipped or b"")
        try:
            with open(real, "rb") as handle:
                body = handle.read(STATIC_MAX_FILE + 1)
        except OSError:
            return None
        if len(body) > STATIC_MAX_FILE:
            return None
        entry = StaticFile()
        entry.mtime, entry.size, entry.body = info.st_mtime_ns, info.st_size, body
        entry.content_type, entry.html, entry.text = MIME_TYPES[extension], extension == ".html", \
            extension in TEXT_EXTENSIONS
        entry.etag = '"%x-%x"' % (info.st_mtime_ns, len(body))
        entry.gzipped = None
        if entry.text and len(body) >= GZIP_MIN_SIZE:
            packed = gzip.compress(body, compresslevel=6, mtime=0)
            if len(packed) < len(body):
                entry.gzipped = packed
        cost = len(body) + len(entry.gzipped or b"")
        if cost <= STATIC_CACHE_FILE:
            self.cache[key] = entry
            self.cache_bytes += cost
            while self.cache_bytes > STATIC_CACHE_TOTAL:
                _, old = self.cache.popitem(last=False)
                self.cache_bytes -= len(old.body) + len(old.gzipped or b"")
        return entry


def accepts_gzip(header):
    """True if Accept-Encoding allows gzip (an explicit gzip entry wins over *)."""
    verdict = None
    for part in (header or "").split(","):
        name, _, params = part.strip().partition(";")
        name = name.strip().lower()
        if name not in ("gzip", "x-gzip", "*"):
            continue
        quality = 1.0
        for param in params.split(";"):
            key, _, value = param.strip().partition("=")
            if key.strip().lower() == "q":
                try:
                    quality = float(value)
                except ValueError:
                    quality = 0.0
        if name != "*" or verdict is None:
            verdict = quality > 0
        if name != "*":
            break
    return bool(verdict)


def etag_matches(header, *etags):
    if not header:
        return False
    if header.strip() == "*":
        return True
    candidates = {tag.strip()[2:] if tag.strip().startswith("W/") else tag.strip() for tag in header.split(",")}
    return any(tag in candidates for tag in etags)


# --------------------------------------------------------------------------------------- HTTP

REASONS = {
    101: "Switching Protocols", 200: "OK", 204: "No Content", 304: "Not Modified", 400: "Bad Request",
    401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 413: "Content Too Large",
    426: "Upgrade Required", 429: "Too Many Requests", 431: "Request Header Fields Too Large",
    500: "Internal Server Error", 503: "Service Unavailable", 505: "HTTP Version Not Supported",
}
TOKEN_RE = re.compile(r"[!#$%&'*+\-.^_`|~0-9A-Za-z]+\Z")
BAD_TARGET = re.compile(r"[^\x21-\x7e]")
BAD_HEADER_VALUE = re.compile(r"[\x00-\x08\x0a-\x1f\x7f]")
SINGLE_HEADERS = {"host", "content-length", "authorization", "origin", "sec-websocket-key"}


class HttpError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status, self.message = status, message


class Request:
    __slots__ = ("method", "target", "path", "version", "headers", "peer", "body")


class Reply:
    __slots__ = ("status", "body", "content_type", "cache", "vary", "extra", "close")

    def __init__(self, status, body=b"", content_type=JSON_TYPE, cache="no-store", vary=(), extra=(), close=False):
        self.status, self.body, self.content_type, self.cache = status, body, content_type, cache
        self.vary, self.extra, self.close = tuple(vary), list(extra), close


def json_reply(status, payload, extra=()):
    return Reply(status, encode_json(payload), extra=extra)


def error_reply(status, message, extra=()):
    return json_reply(status, {"error": message}, extra)


def header_tokens(value):
    return {token.strip().lower() for token in (value or "").split(",") if token.strip()}


def http_date():
    return email.utils.formatdate(usegmt=True)


async def read_request(reader, timeout):
    """Read and parse one request head. Returns None when the peer closed the connection."""
    try:
        raw = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout)
    except asyncio.IncompleteReadError:
        return None
    except asyncio.LimitOverrunError:
        raise HttpError(431, "The HTTP headers are too large.") from None
    text = raw.decode("latin-1").lstrip("\r\n")  # tolerate a stray CRLF between requests
    request_line, *header_lines = text[:-4].split("\r\n") if text else ("",)
    parts = request_line.split(" ")
    if len(parts) != 3 or not TOKEN_RE.match(parts[0]):
        raise HttpError(400, "Invalid HTTP request.")
    method, target, version = parts
    if version not in ("HTTP/1.1", "HTTP/1.0"):
        raise HttpError(505 if version.startswith("HTTP/") else 400, "This HTTP version is not supported.")
    if not (target.startswith("/") or (target == "*" and method == "OPTIONS")) or BAD_TARGET.search(target):
        raise HttpError(400, "Invalid request target.")
    if len(header_lines) > HEADER_COUNT_LIMIT:
        raise HttpError(431, "The request contains too many headers.")
    headers = {}
    for line in header_lines:
        name, separator, value = line.partition(":")
        value = value.strip(" \t")
        if not separator or not TOKEN_RE.match(name) or BAD_HEADER_VALUE.search(value):
            raise HttpError(400, "Invalid HTTP header.")
        name = name.lower()
        if name in headers:
            if name in SINGLE_HEADERS:
                raise HttpError(400, f"The header {name} may only occur once.")
            headers[name] += ", " + value
        else:
            headers[name] = value
    if version == "HTTP/1.1" and "host" not in headers:
        raise HttpError(400, "The Host header is missing.")
    request = Request()
    request.method, request.target, request.version, request.headers = method, target, version, headers
    request.path = target.split("?", 1)[0].split("#", 1)[0]
    request.peer, request.body = "-", b""
    return request


def http_response(status, headers, body=b""):
    lines = [f"HTTP/1.1 {status} {REASONS.get(status, 'Status')}"]
    lines.extend(f"{name}: {value}" for name, value in headers)
    head = ("\r\n".join(lines) + "\r\n\r\n").encode("latin-1")
    return head + body if body else head


async def close_writer(writer, timeout=1.0):
    try:
        writer.close()
        await asyncio.wait_for(writer.wait_closed(), timeout)
    except (asyncio.TimeoutError, OSError):  # ConnectionError is an OSError
        writer.transport.abort()


# --------------------------------------------------------------------------------------- WebSocket

OP_CONTINUATION, OP_TEXT, OP_BINARY, OP_CLOSE, OP_PING, OP_PONG = 0x0, 0x1, 0x2, 0x8, 0x9, 0xA


class WsProtocolError(Exception):
    def __init__(self, code, reason=""):
        super().__init__(reason)
        self.code, self.reason = code, reason


def websocket_accept(key):
    return base64.b64encode(hashlib.sha1((key + WS_GUID).encode("ascii")).digest()).decode("ascii")


def ws_frame(opcode, payload=b""):
    """A single unmasked server frame with FIN set."""
    length = len(payload)
    if length < 126:
        head = struct.pack("!BB", 0x80 | opcode, length)
    elif length < 65536:
        head = struct.pack("!BBH", 0x80 | opcode, 126, length)
    else:
        head = struct.pack("!BBQ", 0x80 | opcode, 127, length)
    return head + payload


def ws_unmask(payload, mask):
    if not payload:
        return b""
    size = len(payload)
    key = (mask * (size // 4 + 1))[:size]
    return (int.from_bytes(payload, "little") ^ int.from_bytes(key, "little")).to_bytes(size, "little")


def ws_close_payload(code, reason=""):
    return b"" if code is None else struct.pack("!H", code) + reason.encode("utf-8")[:120]


async def read_ws_frame(reader, idle_timeout, frame_timeout):
    """Read one client frame: (fin, opcode, unmasked payload). Enforces RFC 6455 client rules."""
    head = await asyncio.wait_for(reader.readexactly(2), idle_timeout)
    return await asyncio.wait_for(_read_ws_frame_rest(reader, head[0], head[1]), frame_timeout)


async def _read_ws_frame_rest(reader, first, second):
    fin, opcode, length = bool(first & 0x80), first & 0x0F, second & 0x7F
    if first & 0x70:
        raise WsProtocolError(1002, "RSV bits are not allowed.")
    if opcode not in (OP_CONTINUATION, OP_TEXT, OP_BINARY, OP_CLOSE, OP_PING, OP_PONG):
        raise WsProtocolError(1002, "Unknown opcode.")
    if not second & 0x80:
        raise WsProtocolError(1002, "Client frames must be masked.")
    if opcode >= OP_CLOSE and (not fin or length > 125):
        raise WsProtocolError(1002, "Invalid control frame.")
    if length == 126:
        (length,) = struct.unpack("!H", await reader.readexactly(2))
    elif length == 127:
        (length,) = struct.unpack("!Q", await reader.readexactly(8))
    if length > MAX_BODY:
        raise WsProtocolError(1009, "Message too large.")
    mask = await reader.readexactly(4)
    payload = await reader.readexactly(length) if length else b""
    return fin, opcode, ws_unmask(payload, mask)


def parse_close(payload):
    """Validate a received close frame; returns the code to echo (None if the frame had none)."""
    if not payload:
        return None
    if len(payload) < 2:
        raise WsProtocolError(1002, "Invalid close frame.")
    (code,) = struct.unpack("!H", payload[:2])
    if not ((1000 <= code <= 1014 and code not in (1004, 1005, 1006)) or 3000 <= code <= 4999):
        raise WsProtocolError(1002, "Invalid close code.")
    try:
        payload[2:].decode("utf-8")
    except UnicodeDecodeError:
        raise WsProtocolError(1007, "Invalid close reason.") from None
    return code


class WsClient:
    """One dashboard connection with a bounded outbox: the newest state frame replaces an unsent one."""

    def __init__(self, writer, peer, write_timeout):
        self.writer, self.peer, self.write_timeout = writer, peer, write_timeout
        self.pending_state = None
        self.control = collections.deque(maxlen=16)
        self.wake = asyncio.Event()
        self.closing = False
        self.last_seen = time.monotonic()
        self.task = None

    def start(self):
        self.task = asyncio.ensure_future(self._run())

    def send_state(self, frame):
        if not self.closing:
            self.pending_state = frame
            self.wake.set()

    def send_control(self, frame):
        if not self.closing:
            self.control.append(frame)
            self.wake.set()

    def send_close(self, code=1000, reason=""):
        """Queue a close frame as the very last frame. No-op if a close was already queued."""
        if self.closing:
            return
        self.pending_state = None
        self.control.clear()
        self.control.append(ws_frame(OP_CLOSE, ws_close_payload(code, reason)))
        self.closing = True
        self.wake.set()

    async def _run(self):
        try:
            while True:
                await self.wake.wait()
                self.wake.clear()
                while self.pending_state is not None or self.control:
                    if self.pending_state is not None:
                        frame, self.pending_state = self.pending_state, None
                    else:
                        frame = self.control.popleft()
                    self.writer.write(frame)
                    await asyncio.wait_for(self.writer.drain(), self.write_timeout)
                if self.closing:
                    return
        except asyncio.TimeoutError:
            LOG.debug("Dashboard %s no longer accepts data and is disconnected.", self.peer)
            self.writer.transport.abort()
        except OSError:
            self.writer.transport.abort()

    async def stop(self):
        """Let a queued close frame go out (briefly), then stop the writer task."""
        if self.task is None:
            return
        if self.closing and not self.task.done():
            await asyncio.wait({self.task}, timeout=1.0)
        if not self.task.done():
            self.task.cancel()
        await asyncio.gather(self.task, return_exceptions=True)


# --------------------------------------------------------------------------------------- server

class Config:
    """Server settings. Tests override the tuning attributes; production reads from_env()."""

    def __init__(self, **overrides):
        self.host, self.port, self.token = "0.0.0.0", DEFAULT_PORT, ""
        self.session_ttl = 21600
        self.data_file, self.web_dir = ROOT / "data" / "hosts.json", ROOT / "web"
        self.allowed_origins, self.allowed_hosts = (), ()
        self.max_clients, self.log_level = 64, "info"
        self.public_url = ""  # only shown in the startup log, e.g. when running in a container
        # Tuning knobs with production defaults.
        self.max_sessions, self.max_hosts = MAX_SESSIONS, MAX_HOSTS
        self.rate, self.burst = 20.0, 60
        self.broadcast_delay, self.heartbeat_interval, self.idle_timeout = 0.05, 20.0, 60.0
        self.sweep_interval, self.header_timeout, self.keepalive_timeout = 30.0, 10.0, 5.0
        self.write_timeout, self.close_grace = 10.0, 1.0
        for name, value in overrides.items():
            if not hasattr(self, name):
                raise TypeError(f"Unknown setting: {name}")
            setattr(self, name, value)

    @classmethod
    def from_env(cls, environ):
        def value(name):
            return environ.get(name, "").strip()

        def integer(name, text, minimum, maximum):
            if not re.fullmatch(r"[0-9]{1,10}", text) or not minimum <= int(text) <= maximum:
                raise ConfigError(f"{name} must be an integer from {minimum} to {maximum} (got {text!r}).")
            return int(text)

        config = cls()
        config.host = value("AU_HOST") or "0.0.0.0"
        port_name = "AU_PORT" if value("AU_PORT") else "PORT"
        config.port = integer(port_name, value(port_name) or str(DEFAULT_PORT), 1024, 65535)
        config.token = value("AU_TOKEN")
        config.public_url = value("AU_PUBLIC_URL")
        config.session_ttl = integer("AU_SESSION_TTL", value("AU_SESSION_TTL") or "21600", 0, 10 ** 9)
        # Relative paths are relative to the folder of server.py (like the .env file itself).
        config.data_file = ROOT / (value("AU_DATA_FILE") or Path("data") / "hosts.json")
        config.web_dir = ROOT / (value("AU_WEB_DIR") or "web")
        config.allowed_origins = split_list(environ.get("AU_ALLOWED_ORIGINS"))
        config.allowed_hosts = split_list(environ.get("AU_ALLOWED_HOSTS"))
        config.max_clients = integer("AU_MAX_CLIENTS", value("AU_MAX_CLIENTS") or "64", 1, 1000)
        level = (value("AU_LOG_LEVEL") or "info").lower()
        config.log_level = "warning" if level == "warn" else level
        if config.log_level not in LOG_LEVELS:
            raise ConfigError("AU_LOG_LEVEL must be debug, info or warning.")
        return config


class AgentUniverseServer:
    def __init__(self, config, universe=None):
        self.config = config
        self.universe = universe or Universe(config.data_file, config.session_ttl,
                                             max_sessions=config.max_sessions, max_hosts=config.max_hosts)
        self.policy = AccessPolicy(config.allowed_hosts, config.allowed_origins)
        self.static = StaticFiles(config.web_dir)
        self.limiter = RateLimiter(config.rate, config.burst)
        self.max_connections = config.max_clients + 128
        self.clients = set()
        self.port = None
        self.started = time.monotonic()
        self._server = None
        self._loop = None
        self._tasks = []
        self._connections = set()
        self._flush_handle = None
        self._stopping = False

    async def start(self):
        self._loop = asyncio.get_running_loop()
        self._server = await asyncio.start_server(self._handle_connection, self.config.host, self.config.port,
                                                  limit=HEADER_LIMIT, backlog=128)
        self.port = self._server.sockets[0].getsockname()[1]
        self.started = time.monotonic()
        self.universe.listener = self._schedule_broadcast
        self._tasks = [self._loop.create_task(self._heartbeat_loop()), self._loop.create_task(self._sweep_loop())]
        if self.static.real_root() is None or self.static.locate("/") is None:
            LOG.warning("The web directory %s has no index.html. The API is running, the dashboard is not available.",
                        self.config.web_dir)

    async def stop(self):
        """Stop accepting, close dashboards with 1001 and end all connections."""
        if self._stopping:
            return
        self._stopping = True
        if self._server is not None:
            self._server.close()
        if self._flush_handle is not None:
            self._flush_handle.cancel()
        for task in self._tasks:
            task.cancel()
        for client in list(self.clients):
            client.send_close(1001, "Server is shutting down")
        deadline = time.monotonic() + self.config.close_grace
        while self.clients and time.monotonic() < deadline:
            await asyncio.sleep(0.02)
        for task in list(self._connections):
            task.cancel()
        if self._connections:
            await asyncio.wait(set(self._connections), timeout=2.0)
        await asyncio.gather(*self._tasks, return_exceptions=True)
        if self._server is not None:
            try:
                await asyncio.wait_for(self._server.wait_closed(), 2.0)
            except asyncio.TimeoutError:
                pass

    # -- broadcasting -------------------------------------------------------------------------------
    def _schedule_broadcast(self):
        if self._flush_handle is None and not self._stopping and self._loop is not None:
            self._flush_handle = self._loop.call_later(self.config.broadcast_delay, self._flush)

    def _flush(self):
        self._flush_handle = None
        events = self.universe.take_events()
        if self.clients:
            frame = ws_frame(OP_TEXT, encode_json(self.universe.state(events)))  # serialized once for all
            for client in list(self.clients):
                client.send_state(frame)

    async def _heartbeat_loop(self):
        while True:
            await asyncio.sleep(self.config.heartbeat_interval)
            if self.clients:
                message = ws_frame(OP_TEXT, encode_json(
                    {"type": "heartbeat", "rev": self.universe.rev, "serverTime": self.universe.clock()}))
                ping = ws_frame(OP_PING, b"au")
                for client in list(self.clients):
                    client.send_control(message)
                    client.send_control(ping)

    async def _sweep_loop(self):
        while True:
            await asyncio.sleep(self.config.sweep_interval)
            try:
                self.universe.sweep()
            except Exception:  # never let the sweep task die
                LOG.exception("Error while removing expired sessions.")

    # -- connections --------------------------------------------------------------------------------
    async def _handle_connection(self, reader, writer):
        if self._stopping or len(self._connections) >= self.max_connections:
            writer.transport.abort()
            return
        task = asyncio.current_task()
        self._connections.add(task)
        peer = writer.get_extra_info("peername")
        peer = peer[0] if isinstance(peer, tuple) and peer else "-"
        try:
            timeout = self.config.header_timeout
            for _ in range(REQUESTS_PER_CONNECTION):
                try:
                    request = await read_request(reader, timeout)
                except HttpError as exc:
                    await self._reply(writer, None, error_reply(exc.status, exc.message), None, False)
                    break
                if request is None:
                    break
                request.peer = peer
                if not await self._dispatch(request, reader, writer):
                    break
                timeout = self.config.keepalive_timeout
        except (asyncio.TimeoutError, asyncio.IncompleteReadError, OSError):
            pass  # idle keep-alive connection, client went away or stalled
        except Exception:
            LOG.exception("Unexpected error on the connection from %s.", peer)
        finally:
            self._connections.discard(task)
            await close_writer(writer)

    async def _dispatch(self, request, reader, writer):
        """Handle one request. Returns True if the connection stays open for the next request."""
        headers = request.headers
        keep_alive = not self._stopping and (
            "keep-alive" in header_tokens(headers.get("connection")) if request.version == "HTTP/1.0"
            else "close" not in header_tokens(headers.get("connection")))
        host_header, origin = headers.get("host"), headers.get("origin")
        if not self.policy.host_allowed(host_header):
            return await self._reply(writer, request, error_reply(403, MSG_HOST), None, False)
        origin_ok = self.policy.origin_allowed(origin, host_header)
        cors = origin if origin is not None and origin_ok else None
        try:
            request.body = await self._read_body(request, reader, writer)
        except HttpError as exc:
            return await self._reply(writer, request, error_reply(exc.status, exc.message), cors, False)
        method, path = request.method, request.path
        if method == "OPTIONS":
            reply = self._preflight(request, origin, origin_ok)
        elif path == "/ws":
            return await self._websocket(request, reader, writer, origin_ok)
        elif path == "/api/events":
            reply = self._post_events(request, origin_ok)
        elif path in ("/api/health", "/api/state"):
            if method not in ("GET", "HEAD"):
                reply = error_reply(405, MSG_METHOD, [("Allow", "GET, HEAD, OPTIONS")])
            elif path == "/api/health":
                reply = json_reply(200, {"status": "ok", "version": __version__,
                                         "uptime": int(time.monotonic() - self.started),
                                         "hosts": self.universe.active_hosts(),
                                         "sessions": len(self.universe.sessions), "clients": len(self.clients)})
            else:
                reply = Reply(200, encode_json(self.universe.state()))
        elif path == "/api" or path.startswith("/api/"):
            reply = error_reply(404, MSG_NOT_FOUND)
        else:
            reply = self._static(request)
        return await self._reply(writer, request, reply, cors, keep_alive)

    async def _read_body(self, request, reader, writer):
        headers = request.headers
        if "transfer-encoding" in headers:
            raise HttpError(400, "Transfer-Encoding is not supported. Send the body with Content-Length.")
        length = headers.get("content-length")
        if length is None:
            return b""
        if not re.fullmatch(r"[0-9]{1,12}", length):
            raise HttpError(400, "Invalid Content-Length header.")
        length = int(length)
        if length > MAX_BODY:
            raise HttpError(413, f"The request is too large (at most {MAX_BODY // 1024} KiB).")
        if not length:
            return b""
        if request.version == "HTTP/1.1" and headers.get("expect", "").lower() == "100-continue":
            writer.write(b"HTTP/1.1 100 Continue\r\n\r\n")
        return await asyncio.wait_for(reader.readexactly(length), self.config.header_timeout)

    async def _reply(self, writer, request, reply, cors, keep_alive):
        """Write a response. Returns whether the connection stays open."""
        keep_alive = keep_alive and not reply.close
        empty = reply.status in (204, 304)
        headers = [("Server", SERVER_NAME), ("Date", http_date())]
        if not empty:
            headers += [("Content-Type", reply.content_type), ("Content-Length", str(len(reply.body)))]
        headers += [("Cache-Control", reply.cache), ("X-Content-Type-Options", "nosniff"),
                    ("Referrer-Policy", "no-referrer")]
        vary = list(reply.vary)
        if cors is not None:
            headers.append(("Access-Control-Allow-Origin", cors))
            vary.append("Origin")
        if vary:
            headers.append(("Vary", ", ".join(vary)))
        headers += reply.extra
        headers.append(("Connection", "keep-alive" if keep_alive else "close"))
        send_body = not empty and (request is None or request.method != "HEAD")
        writer.write(http_response(reply.status, headers, reply.body if send_body else b""))
        await asyncio.wait_for(writer.drain(), self.config.write_timeout)
        return keep_alive

    # -- routes -------------------------------------------------------------------------------------
    def _preflight(self, request, origin, origin_ok):
        if origin is None:
            return Reply(204, extra=[("Allow", "GET, HEAD, POST, OPTIONS")])
        if not origin_ok:
            return error_reply(403, MSG_ORIGIN)
        extra = [("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS"),
                 ("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Agent-Universe-Token"),
                 ("Access-Control-Max-Age", "600")]
        if request.headers.get("access-control-request-private-network", "").lower() == "true":
            extra.append(("Access-Control-Allow-Private-Network", "true"))
        return Reply(204, extra=extra)

    def _post_events(self, request, origin_ok):
        if request.method != "POST":
            return error_reply(405, MSG_METHOD, [("Allow", "POST, OPTIONS")])
        if not origin_ok:
            return error_reply(403, MSG_ORIGIN)
        if not self.limiter.allow(request.peer):
            return error_reply(429, "Too many requests. Wait a moment and try again.", [("Retry-After", "1")])
        if self.config.token and not self._token_ok(request.headers):
            return error_reply(401, "The token is missing or wrong. Send it as Authorization: Bearer <token> "
                                    "or in the X-Agent-Universe-Token header.",
                               [("WWW-Authenticate", 'Bearer realm="agent-universe"')])
        try:
            accepted = self.universe.apply(parse_payload(decode_json(request.body)))
        except ValidationError as exc:
            return error_reply(400, str(exc))
        except CapacityError as exc:
            return error_reply(429, str(exc))
        return json_reply(200, {"ok": True, "rev": self.universe.rev, "accepted": accepted})

    def _token_ok(self, headers):
        expected = self.config.token.encode("utf-8")
        scheme, _, credentials = headers.get("authorization", "").partition(" ")
        candidates = [credentials.strip()] if scheme.lower() == "bearer" else []
        if "x-agent-universe-token" in headers:
            candidates.append(headers["x-agent-universe-token"])
        # Header values were decoded as Latin-1; encoding back yields the raw bytes (UTF-8 tokens work).
        results = [hmac.compare_digest(candidate.encode("latin-1"), expected) for candidate in candidates]
        return any(results)

    def _static(self, request):
        if request.method not in ("GET", "HEAD"):
            return error_reply(405, MSG_METHOD, [("Allow", "GET, HEAD, OPTIONS")])
        entry = self.static.get(request.path)
        if entry is None:
            if request.path in ("/", "/index.html") and self.static.locate("/") is None:
                return error_reply(404, "The dashboard is not installed (web/index.html is missing).")
            return error_reply(404, MSG_NOT_FOUND)
        compressed = entry.gzipped is not None and accepts_gzip(request.headers.get("accept-encoding"))
        etag = entry.etag[:-1] + '-gz"' if compressed else entry.etag
        vary = ("Accept-Encoding",) if entry.text else ()
        if etag_matches(request.headers.get("if-none-match"), entry.etag, entry.etag[:-1] + '-gz"'):
            return Reply(304, cache="no-cache", vary=vary, extra=[("ETag", etag)])
        extra = [("ETag", etag)]
        if compressed:
            extra.append(("Content-Encoding", "gzip"))
        if entry.html:
            extra.append(("Content-Security-Policy", CSP))
        return Reply(200, entry.gzipped if compressed else entry.body, entry.content_type, "no-cache", vary, extra)

    # -- WebSocket ----------------------------------------------------------------------------------
    def _websocket_problem(self, request, origin_ok):
        """Validate the opening handshake. Returns an error Reply or None."""
        headers = request.headers
        if request.method != "GET":
            return error_reply(405, MSG_METHOD, [("Allow", "GET, OPTIONS")])
        if "websocket" not in header_tokens(headers.get("upgrade")):
            return error_reply(426, "This path expects a WebSocket connection.", [("Upgrade", "websocket")])
        if request.version != "HTTP/1.1" or "upgrade" not in header_tokens(headers.get("connection")):
            return error_reply(400, "Invalid WebSocket handshake.")
        if headers.get("sec-websocket-version", "").strip() != "13":
            return error_reply(426, "Only WebSocket version 13 is supported.", [("Sec-WebSocket-Version", "13")])
        try:
            valid_key = len(base64.b64decode(headers.get("sec-websocket-key", "").strip(), validate=True)) == 16
        except (binascii.Error, ValueError):
            valid_key = False
        if not valid_key:
            return error_reply(400, "Invalid Sec-WebSocket-Key.")
        if not origin_ok:
            return error_reply(403, MSG_ORIGIN)
        if self._stopping or len(self.clients) >= self.config.max_clients:
            return error_reply(503, f"Too many dashboard connections (at most {self.config.max_clients}).",
                               [("Retry-After", "10")])
        return None

    async def _websocket(self, request, reader, writer, origin_ok):
        problem = self._websocket_problem(request, origin_ok)
        if problem is not None:
            return await self._reply(writer, request, problem, None, False)
        accept = websocket_accept(request.headers["sec-websocket-key"].strip())
        writer.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                      f"Sec-WebSocket-Accept: {accept}\r\nServer: {SERVER_NAME}\r\n\r\n").encode("ascii"))
        client = WsClient(writer, request.peer, self.config.write_timeout)
        client.send_state(ws_frame(OP_TEXT, encode_json(self.universe.state())))  # snapshot, events: []
        self.clients.add(client)
        client.start()
        LOG.debug("Dashboard %s connected (%d active).", client.peer, len(self.clients))
        try:
            await self._ws_session(client, reader)
        finally:
            self.clients.discard(client)
            LOG.debug("Dashboard %s disconnected (%d active).", client.peer, len(self.clients))
            await client.stop()
        return False

    async def _ws_session(self, client, reader):
        fragments, fragment_opcode = None, OP_TEXT
        try:
            while True:
                fin, opcode, payload = await read_ws_frame(reader, self.config.idle_timeout,
                                                           self.config.header_timeout)
                client.last_seen = time.monotonic()
                if opcode == OP_CLOSE:
                    client.send_close(parse_close(payload))  # echo; no-op if we initiated the close
                    return
                if opcode == OP_PING:
                    client.send_control(ws_frame(OP_PONG, payload))
                elif opcode == OP_CONTINUATION:
                    if fragments is None:
                        raise WsProtocolError(1002, "Unexpected continuation frame.")
                    if len(fragments) + len(payload) > MAX_BODY:
                        raise WsProtocolError(1009, "Message too large.")
                    fragments += payload
                    if fin:
                        self._ws_message(client, fragment_opcode, bytes(fragments))
                        fragments = None
                elif opcode in (OP_TEXT, OP_BINARY):
                    if fragments is not None:
                        raise WsProtocolError(1002, "Fragmented message is incomplete.")
                    if fin:
                        self._ws_message(client, opcode, payload)
                    else:
                        fragments, fragment_opcode = bytearray(payload), opcode
        except WsProtocolError as exc:
            client.send_close(exc.code, exc.reason)
        except asyncio.TimeoutError:
            LOG.debug("Dashboard %s was silent for too long and is disconnected.", client.peer)
            client.send_close(1001, "Timeout")
        except (asyncio.IncompleteReadError, OSError):
            pass

    def _ws_message(self, client, opcode, payload):
        if opcode != OP_TEXT:
            return  # binary messages are ignored
        try:
            text = payload.decode("utf-8")
        except UnicodeDecodeError:
            raise WsProtocolError(1007, "Text is not valid UTF-8.") from None
        if len(text) > 1024:
            return
        try:
            message = json.loads(text)
        except ValueError:
            return
        if isinstance(message, dict) and message.get("type") == "ping":
            client.send_control(ws_frame(OP_TEXT, encode_json({"type": "pong", "serverTime": self.universe.clock()})))


# --------------------------------------------------------------------------------------- startup

ENV_LINE = re.compile(r"\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*\Z")


def env_file_path(environ):
    explicit = environ.get("AU_ENV_FILE", "").strip()
    return (Path(explicit), True) if explicit else (ROOT / ".env", False)


def load_env_file(path, environ, required=False):
    """Load simple KEY=VALUE lines without overriding variables that are already set.

    Returns the numbers of lines that were ignored because they are malformed.
    """
    try:
        text = Path(path).read_text(encoding="utf-8-sig")
    except FileNotFoundError:
        if required:
            raise ConfigError(f"The configuration file {path} from AU_ENV_FILE does not exist.") from None
        return []
    except (OSError, UnicodeDecodeError) as exc:
        raise ConfigError(f"The configuration file {path} is not readable: {exc}") from None
    ignored = []
    for number, line in enumerate(text.splitlines(), 1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        match = ENV_LINE.match(line)
        if not match:
            ignored.append(number)
            continue
        key, value = match.groups()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        if key not in environ:
            environ[key] = value
    return ignored


def bind_error_message(host, port, exc):
    if exc.errno == errno.EADDRINUSE or getattr(exc, "winerror", None) == 10048:
        return (f"Port {port} is already in use. Stop the other program or choose a different port "
                "with AU_PORT.")
    if exc.errno == errno.EACCES:
        return f"No permission to open port {port}. Use port 1024 or higher."
    if exc.errno == errno.EADDRNOTAVAIL:
        return f"The address {host} does not belong to this machine. Check AU_HOST."
    return f"The service could not bind to {host}:{port}: {exc.strerror or exc}"


def primary_address():
    """The address of the default route's interface (no packet is sent)."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("192.0.2.1", 9))
            address = probe.getsockname()[0]
    except OSError:
        return None
    return None if address.startswith("0.") else address


def display_url(host, port):
    address = (primary_address() or "localhost") if host in ("0.0.0.0", "::", "") else host
    return f"http://[{address}]:{port}/" if ":" in address else f"http://{address}:{port}/"


def setup_logging(level_name):
    # Under systemd the journal adds its own timestamps.
    fmt = "%(levelname)s %(message)s" if os.environ.get("JOURNAL_STREAM") else "%(asctime)s %(levelname)s %(message)s"
    logging.basicConfig(level=LOG_LEVELS[level_name], format=fmt, datefmt="%Y-%m-%d %H:%M:%S", stream=sys.stderr)
    logging.getLogger("asyncio").setLevel(logging.WARNING)


def install_signal_handlers(loop, callback):
    if os.name == "posix":
        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(sig, callback)
        return
    # Windows has no loop.add_signal_handler(); Ctrl+C and Ctrl+Break arrive as Python-level signals.
    def handler(signum, frame):
        loop.call_soon_threadsafe(callback)
    for name in ("SIGINT", "SIGBREAK"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), handler)


async def serve(config):
    app = AgentUniverseServer(config)
    try:
        await app.start()
    except OSError as exc:
        LOG.error("Agent Universe could not be started. %s", bind_error_message(config.host, config.port, exc))
        return 1
    stop = asyncio.Event()
    install_signal_handlers(asyncio.get_running_loop(), stop.set)
    LOG.info("Agent Universe %s is running at %s (status updates: POST /api/events, WebSocket: /ws)",
             __version__, config.public_url or display_url(config.host, app.port))
    if config.token:
        LOG.info("POST /api/events requires the token from AU_TOKEN.")
    try:
        await stop.wait()
    finally:
        LOG.info("Agent Universe is shutting down.")
        await app.stop()
    return 0


def main():
    try:
        path, required = env_file_path(os.environ)
        ignored = load_env_file(path, os.environ, required)
        config = Config.from_env(os.environ)
    except ConfigError as exc:
        print(f"Agent Universe could not be started. {exc}", file=sys.stderr)
        return 2
    setup_logging(config.log_level)
    for number in ignored:
        LOG.warning("Ignored line %d in %s (expected NAME=value).", number, path)
    try:
        return asyncio.run(serve(config))
    except KeyboardInterrupt:  # fallback if Ctrl+C arrives before the handlers are installed
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
