#!/usr/bin/env python3
"""Agent Universe reporter for dev machines.

Pushes coding-agent session status to the Agent Universe broker (POST /api/events).

Subcommands:
  send          one-shot status update (usable by any agent, tool or script)
  hook          Claude Code hook adapter (reads the hook JSON from stdin)
  install       install the hook adapter into Claude Code's settings.json
  uninstall     remove our hook entries again (optionally the installed files)
  print-config  print the hooks block for a manual installation
  status        show the configuration and check GET /api/health

Standard library only, Python >= 3.8, Windows/macOS/Linux.

The hook path is latency critical (Claude Code waits for synchronous hooks): it
imports nothing heavy (no json, socket, re, argparse) and uses the C
accelerators _json and _socket directly. It never writes to stdout, never raises
and always exits with code 0.
"""

import os
import sys
import time

VERSION = "1.0.0"
SCRIPT_BASENAME = "universe_reporter"  # our hook entries are recognized by this name
LAUNCHER_NAME = SCRIPT_BASENAME + "_hook.py"
HOME_ENV = "AU_REPORTER_HOME"
DEFAULT_PORT = 8090

BREAKER_SECONDS = 30.0  # skip the network this long after a failure
HOOK_TIMEOUTS = (0.5, 1.5)  # (connect, total) seconds for normal hook events
SESSION_END_TIMEOUTS = (0.3, 0.8)  # SessionEnd hooks share a 1.5 s budget in Claude Code
CLI_TIMEOUTS = (3.0, 8.0)
REFRESH_SECONDS = 300.0  # re-send an unchanged state after this long
WAIT_STALE_SECONDS = 2.0  # a new tool call of the same agent resolves older prompts
PRUNE_SECONDS = 2 * 86400  # local session state older than this is deleted
RESYNC_MAX_AGE = 6 * 3600  # sessions re-sent after a server restart (server TTL default)
LOG_MAX_BYTES = 256 * 1024
MAX_STDIN = 64 << 20
MAX_PARSE = 16 << 20
HOOK_TIMEOUT_SECONDS = 10  # per-hook "timeout" written into settings.json (safety net)
EXEC_FORM_MIN_VERSION = (2, 1, 139)  # Claude Code: hook "args" (exec form)
ON_FAILURE_MIN_VERSION = (2, 1, 295)  # Claude Code: hook "onFailure"

IS_WIN = os.name == "nt"

INTERACTIVE_TOOLS = ("AskUserQuestion", "ExitPlanMode")
AGENT_TOOLS = ("Agent", "Task")  # "Task" is the pre-2.1.63 name of the sub-agent tool
WAIT_NOTIFICATIONS = ("permission_prompt", "elicitation_dialog", "elicitation_url_dialog")
RESET_SOURCES = ("startup", "resume", "clear", "fork")
WAIT_PREFIXES = ("p~", "q~", "n~", "e~")
AGENT_PREFIXES = ("a~", "t~")

# Tools that never need a permission prompt and are not interactive: their
# PostToolUse is irrelevant for us, so the hook is not even started for them.
POST_TOOL_MATCHER = "^(?!(?:Read|Glob|Grep|LS|TodoWrite|TaskCreate|TaskGet|TaskList|TaskUpdate|ToolSearch)$)"

# (event, matcher) pairs registered by `install`.
HOOK_EVENTS = (
    ("SessionStart", None),
    ("UserPromptSubmit", None),
    ("PreToolUse", None),
    ("PermissionRequest", None),
    ("PostToolUse", POST_TOOL_MATCHER),
    ("PostToolUseFailure", POST_TOOL_MATCHER),
    ("Notification", "permission_prompt|idle_prompt|elicitation_dialog|elicitation_url_dialog"),
    ("SubagentStart", None),
    ("SubagentStop", None),
    ("Stop", None),
    ("StopFailure", None),
    ("Elicitation", None),
    ("ElicitationResult", None),
    ("SessionEnd", None),
)
HANDLED_EVENTS = frozenset(event for event, _ in HOOK_EVENTS)


# ----------------------------------------------------------------------------------------------
# Minimal JSON on top of the C accelerator (importing `json` costs ~50 ms on Windows)
# ----------------------------------------------------------------------------------------------
_json_scan = None
_json_str = None


def _init_json():
    global _json_scan, _json_str
    try:
        import _json

        class _Ctx(object):
            pass

        ctx = _Ctx()
        ctx.strict = False
        ctx.object_hook = None
        ctx.object_pairs_hook = None
        ctx.parse_float = float
        ctx.parse_int = int
        ctx.parse_constant = {"NaN": float("nan"), "Infinity": float("inf"),
                              "-Infinity": float("-inf")}.__getitem__
        ctx.memo = {}
        _json_scan = _json.make_scanner(ctx)
        _json_str = _json.encode_basestring_ascii
    except Exception:  # other Python implementations
        import json
        _json_scan = False
        _json_str = json.dumps


def json_loads(text):
    if _json_scan is None:
        _init_json()
    if isinstance(text, (bytes, bytearray)):
        text = bytes(text).decode("utf-8", "replace")
    if text.startswith("﻿"):
        text = text[1:]
    if _json_scan is False:
        import json
        return json.loads(text)
    start = len(text) - len(text.lstrip(" \t\r\n"))
    try:
        obj, end = _json_scan(text, start)
    except StopIteration:
        raise ValueError("not JSON")
    if text[end:].strip(" \t\r\n"):
        raise ValueError("data after the JSON value")
    return obj


def json_dumps(obj):
    if _json_scan is None:
        _init_json()
    enc = _json_str

    def dump(o):
        if o is None:
            return "null"
        if o is True:
            return "true"
        if o is False:
            return "false"
        if isinstance(o, str):
            return enc(o)
        if isinstance(o, int):
            return str(int(o))
        if isinstance(o, float):
            return repr(o) if o == o and o not in (float("inf"), float("-inf")) else "null"
        if isinstance(o, dict):
            return "{" + ",".join(enc(str(k)) + ":" + dump(v) for k, v in o.items()) + "}"
        if isinstance(o, (list, tuple)):
            return "[" + ",".join(dump(v) for v in o) + "]"
        return enc(str(o))

    return dump(obj)


# ----------------------------------------------------------------------------------------------
# Small helpers
# ----------------------------------------------------------------------------------------------
def truthy(value):
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


def clean_text(value, maxlen):
    """Strip control characters (C0, DEL, C1) and surrounding blanks, cut to maxlen."""
    if not isinstance(value, str):
        value = "" if value is None else str(value)
    value = "".join(ch for ch in value if ch >= " " and not ("\x7f" <= ch <= "\x9f"))
    return value.strip()[:maxlen].strip()


def safe_name(value, maxlen=64):
    """File-name safe token: [A-Za-z0-9_.-], never empty, never '.'/'..'."""
    out = []
    for ch in str(value)[: maxlen * 2]:
        out.append(ch if (ch.isascii() and (ch.isalnum() or ch in "-_.")) else "_")
    name = "".join(out)[:maxlen].strip(".")
    return name or "_"


def num(value, default=0.0):
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def hostname():
    try:
        import _socket
        name = _socket.gethostname()
    except Exception:
        name = os.environ.get("COMPUTERNAME") or os.environ.get("HOSTNAME") or ""
    return clean_text(name, 64) or "unknown"


def normalize_server(url):
    """'server.local' -> 'http://server.local:8090'; explicit schemes keep their port. No trailing '/'."""
    url = clean_text(url, 2048)
    if not url:
        return ""
    if "://" not in url:
        hostport = url.split("/", 1)[0]
        has_port = "]:" in hostport if hostport.startswith("[") else ":" in hostport
        if not has_port:
            url = hostport + ":%d" % DEFAULT_PORT + url[len(hostport):]
        url = "http://" + url
    return url.rstrip("/")


# ----------------------------------------------------------------------------------------------
# Files (race-tolerant, never raise)
# ----------------------------------------------------------------------------------------------
def read_bytes(path):
    for attempt in range(3):
        try:
            with open(path, "rb") as handle:
                return handle.read()
        except FileNotFoundError:
            return None
        except PermissionError:  # Windows: file is being replaced right now
            time.sleep(0.002 * (attempt + 1))
        except OSError:
            return None
    return None


def read_json_file(path):
    data = read_bytes(path)
    if not data:
        return None
    try:
        obj = json_loads(data)
    except Exception:
        return None
    return obj if isinstance(obj, dict) else None


_tmp_counter = [0]


def write_atomic(path, data):
    """Write via temp file + os.replace (atomic). Returns True on success."""
    if isinstance(data, str):
        data = data.encode("utf-8")
    _tmp_counter[0] += 1
    tmp = "%s.%d.%d.tmp" % (path, os.getpid(), _tmp_counter[0])
    try:
        try:
            handle = open(tmp, "wb")
        except FileNotFoundError:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            handle = open(tmp, "wb")
        with handle:
            handle.write(data)
    except OSError:
        return False
    for attempt in range(6):
        try:
            os.replace(tmp, path)
            return True
        except PermissionError:  # Windows: target open in another process
            time.sleep(0.002 * (attempt + 1))
        except OSError:
            break
    remove_file(tmp)
    return False


def touch_marker(dirpath, name):
    """Create an empty marker file. True only if this call created it."""
    path = os.path.join(dirpath, name)
    for attempt in range(4):
        try:
            os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644))
            return True
        except FileExistsError:
            return False
        except FileNotFoundError:
            try:
                os.makedirs(dirpath, exist_ok=True)
            except OSError:
                return False
        except PermissionError:  # Windows: same name is being deleted
            time.sleep(0.002 * (attempt + 1))
        except OSError:
            return False
    return False


def remove_file(path):
    """Delete a file. True only if this call deleted it (atomic claim)."""
    for attempt in range(3):
        try:
            os.remove(path)
            return True
        except FileNotFoundError:
            return False
        except PermissionError:  # Windows: delete pending in another process
            time.sleep(0.002 * (attempt + 1))
        except OSError:
            return False
    return False


def listdir(path):
    try:
        return os.listdir(path)
    except OSError:
        return []


def rmtree(path):
    try:
        entries = list(os.scandir(path))
    except OSError:
        entries = []
    for entry in entries:
        try:
            if entry.is_dir(follow_symlinks=False):
                rmtree(entry.path)
            else:
                os.remove(entry.path)
        except OSError:
            pass
    try:
        os.rmdir(path)
    except OSError:
        pass


def mtime(path, default=0.0):
    try:
        return os.stat(path).st_mtime
    except OSError:
        return default


# ----------------------------------------------------------------------------------------------
# Paths, configuration, debug log
# ----------------------------------------------------------------------------------------------
def reporter_home(env=None):
    env = os.environ if env is None else env
    custom = (env.get(HOME_ENV) or "").strip()
    if custom:
        return os.path.abspath(os.path.expanduser(custom))
    return os.path.join(os.path.expanduser("~"), ".agent-universe")


def load_config(home, env=None, overrides=None):
    """Precedence: CLI overrides > environment (AU_*) > config.json > defaults."""
    env = os.environ if env is None else env
    overrides = overrides or {}
    path = os.path.join(home, "config.json")
    data = read_json_file(path) or {}
    cfg, sources = {}, {}
    spec = (("server", "AU_SERVER"), ("token", "AU_TOKEN"), ("hostId", "AU_HOST_ID"),
            ("hostLabel", "AU_HOST_LABEL"))
    for key, env_name in spec:
        if overrides.get(key) is not None:
            cfg[key], sources[key] = str(overrides[key]), "command line"
        elif (env.get(env_name) or "").strip():
            cfg[key], sources[key] = env[env_name].strip(), "environment (%s)" % env_name
        elif isinstance(data.get(key), str) and data[key].strip():
            cfg[key], sources[key] = data[key].strip(), "config.json"
        else:
            cfg[key], sources[key] = "", "default"
    if (env.get("AU_IDLE_PROMPT_WAITING") or "").strip():
        cfg["idlePromptWaiting"] = truthy(env["AU_IDLE_PROMPT_WAITING"])
    else:
        cfg["idlePromptWaiting"] = data.get("idlePromptWaiting") is True
    cfg["server"] = normalize_server(cfg["server"])
    token = clean_text(cfg["token"], 512)
    cfg["token"] = token if token == cfg["token"].strip() else ""  # no control chars in headers
    if not cfg["hostId"]:
        cfg["hostId"] = hostname().lower()
        sources["hostId"] = "default (computer name)"
    if not cfg["hostLabel"]:
        cfg["hostLabel"] = hostname()
        sources["hostLabel"] = "default (computer name)"
    cfg["hostId"] = clean_text(cfg["hostId"], 64) or "unknown"
    cfg["hostLabel"] = clean_text(cfg["hostLabel"], 40) or cfg["hostId"][:40]
    cfg["_sources"] = sources
    cfg["_path"] = path
    cfg["_exists"] = bool(data) or os.path.exists(path)
    return cfg


def write_log(home, line):
    path = os.path.join(home, "reporter.log")
    try:
        if mtime(path) and os.path.getsize(path) > LOG_MAX_BYTES:
            os.replace(path, path + ".1")
    except OSError:
        pass
    try:
        stamp = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime())
        with open(path, "a", encoding="utf-8") as handle:
            handle.write("%s pid=%d %s\n" % (stamp, os.getpid(), line))
    except OSError:
        try:
            os.makedirs(home, exist_ok=True)
        except OSError:
            pass


# ----------------------------------------------------------------------------------------------
# Tiny HTTP/1.1 client on _socket (importing socket/urllib costs 40-200 ms on Windows)
# ----------------------------------------------------------------------------------------------
def split_url(url):
    """-> (scheme, host, port, path). Raises ValueError for unusable URLs."""
    if "://" not in url:
        url = "http://" + url
    scheme, rest = url.split("://", 1)
    scheme = scheme.lower()
    if scheme not in ("http", "https"):
        raise ValueError("only http:// and https:// are supported")
    hostport, slash, path = rest.partition("/")
    path = "/" + path if slash else "/"
    if "@" in hostport:
        hostport = hostport.rsplit("@", 1)[1]
    port = None
    if hostport.startswith("["):
        end = hostport.find("]")
        if end < 0:
            raise ValueError("invalid IPv6 address")
        host = hostport[1:end]
        if hostport[end + 1:end + 2] == ":":
            port = hostport[end + 2:]
    else:
        host, colon, port_text = hostport.partition(":")
        if colon:
            port = port_text
    if not host:
        raise ValueError("the server address has no host")
    if port in (None, ""):
        port = 443 if scheme == "https" else 80
    else:
        if not str(port).isdigit() or not 0 < int(port) < 65536:
            raise ValueError("invalid port")
        port = int(port)
    return scheme, host, port, path


def resolve(host, port, timeout):
    """Address list (IPv4 first). Name lookups run in a thread so they can time out."""
    import _socket
    name = "127.0.0.1" if host.lower() == "localhost" else host
    for family in (_socket.AF_INET, getattr(_socket, "AF_INET6", None)):
        if family is None:
            continue
        try:
            _socket.inet_pton(family, name)
        except (OSError, ValueError):
            continue
        return [(family, (name, port) if family == _socket.AF_INET else (name, port, 0, 0))]
    import _thread
    box = {}
    lock = _thread.allocate_lock()
    lock.acquire()

    def work():
        try:
            box["r"] = _socket.getaddrinfo(name, port, 0, _socket.SOCK_STREAM)
        except BaseException as exc:  # noqa: B902 - reported to the caller
            box["e"] = exc
        finally:
            lock.release()

    _thread.start_new_thread(work, ())
    if not lock.acquire(True, max(0.01, timeout)):
        raise OSError("resolving %s takes too long" % host)
    if "e" in box:
        raise OSError("cannot resolve %s (%s)" % (host, box["e"]))
    infos = box.get("r") or []
    v4 = [(i[0], i[4]) for i in infos if i[0] == _socket.AF_INET]
    v6 = [(i[0], i[4]) for i in infos if i[0] != _socket.AF_INET]
    if not v4 and not v6:
        raise OSError("no address for %s" % host)
    return (v4 + v6)[:4]


def _response_complete(buf):
    end = buf.find(b"\r\n\r\n")
    if end < 0:
        return False
    head = bytes(buf[:end]).lower()
    pos = head.find(b"\r\ncontent-length:")
    if pos >= 0:
        stop = head.find(b"\r\n", pos + 2)
        value = head[pos + 17: stop if stop >= 0 else len(head)].strip()
        try:
            return len(buf) - (end + 4) >= int(value)
        except ValueError:
            return False
    if b"\r\ntransfer-encoding:" in head and b"chunked" in head:
        return bytes(buf).endswith(b"0\r\n\r\n")
    return head.startswith((b"http/1.1 204", b"http/1.0 204", b"http/1.1 304"))


def _dechunk(body):
    out, pos = bytearray(), 0
    while True:
        line_end = body.find(b"\r\n", pos)
        if line_end < 0:
            break
        try:
            size = int(body[pos:line_end].split(b";")[0].strip() or b"0", 16)
        except ValueError:
            break
        if size == 0:
            break
        out += body[line_end + 2: line_end + 2 + size]
        pos = line_end + 2 + size + 2
    return bytes(out)


def _parse_response(data):
    head, sep, body = data.partition(b"\r\n\r\n")
    if not sep:
        raise OSError("incomplete HTTP response")
    lines = head.split(b"\r\n")
    parts = lines[0].split(None, 2)
    if len(parts) < 2 or not parts[0].startswith(b"HTTP/") or not parts[1].isdigit():
        raise OSError("invalid HTTP response")
    headers = {}
    for line in lines[1:]:
        key, _, value = line.partition(b":")
        headers[key.strip().lower()] = value.strip()
    if headers.get(b"transfer-encoding", b"").lower() == b"chunked":
        body = _dechunk(body)
    elif headers.get(b"content-length", b"").isdigit():
        body = body[: int(headers[b"content-length"])]
    return int(parts[1]), body


def _request_headers(method, host, port, scheme, path, body, token):
    default_port = 443 if scheme == "https" else 80
    host_header = "[%s]" % host if ":" in host else host
    if port != default_port:
        host_header += ":%d" % port
    lines = ["%s %s HTTP/1.1" % (method, path), "Host: " + host_header,
             "User-Agent: agent-universe-reporter/" + VERSION, "Accept: application/json",
             "Connection: close"]
    if body is not None:
        lines += ["Content-Type: application/json", "Content-Length: %d" % len(body)]
    if token:
        lines.append("Authorization: Bearer " + token)
    return ("\r\n".join(lines) + "\r\n\r\n").encode("utf-8")


def http_request(method, url, body=None, token="", connect_timeout=3.0, total_timeout=8.0):
    """Minimal HTTP client. Returns (status, body bytes); raises OSError/ValueError."""
    scheme, host, port, path = split_url(url)
    deadline = time.monotonic() + total_timeout
    if scheme == "https":
        return _https_request(method, host, port, path, body, token, connect_timeout, deadline)
    import _socket
    addresses = resolve(host, port, min(connect_timeout, total_timeout))
    sock, last_error = None, None
    for family, address in addresses:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        candidate = _socket.socket(family, _socket.SOCK_STREAM)
        try:
            candidate.settimeout(max(0.01, min(connect_timeout, remaining)))
            candidate.connect(address)
            sock = candidate
            break
        except OSError as exc:
            last_error = exc
            candidate.close()
    if sock is None:
        raise last_error or OSError("timeout while connecting")
    try:
        sock.settimeout(max(0.01, deadline - time.monotonic()))
        sock.sendall(_request_headers(method, host, port, scheme, path, body, token) + (body or b""))
        buf = bytearray()
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise OSError("timeout while waiting for the response")
            sock.settimeout(remaining)
            chunk = sock.recv(65536)
            if not chunk:
                break
            buf += chunk
            if len(buf) > (4 << 20) or _response_complete(buf):
                break
    finally:
        sock.close()
    return _parse_response(bytes(buf))


def _https_request(method, host, port, path, body, token, connect_timeout, deadline):
    import http.client
    import ssl
    conn = http.client.HTTPSConnection(host, port, timeout=connect_timeout,
                                       context=ssl.create_default_context())
    try:
        headers = {"User-Agent": "agent-universe-reporter/" + VERSION, "Accept": "application/json",
                   "Connection": "close"}
        if body is not None:
            headers["Content-Type"] = "application/json"
        if token:
            headers["Authorization"] = "Bearer " + token
        conn.connect()
        conn.sock.settimeout(max(0.01, deadline - time.monotonic()))
        conn.request(method, path, body=body, headers=headers)
        response = conn.getresponse()
        return response.status, response.read(4 << 20)
    finally:
        conn.close()


# ----------------------------------------------------------------------------------------------
# Circuit breaker (file mtime = time of the last network failure)
# ----------------------------------------------------------------------------------------------
def breaker_path(home):
    return os.path.join(home, "state", "breaker")


def breaker_state(home, now=None):
    """None (closed), 'open' (skip the network) or 'expired' (probe again)."""
    stamp = mtime(breaker_path(home), None)
    if stamp is None:
        return None
    now = time.time() if now is None else now
    return "open" if 0 <= now - stamp < BREAKER_SECONDS else "expired"


def trip_breaker(home, reason):
    write_atomic(breaker_path(home), clean_text(reason, 300))


def post_events(home, cfg, payloads, timeouts):
    """POST one payload or a batch. Returns (ok, rev, error). Trips the breaker on network errors."""
    body = json_dumps(payloads[0] if len(payloads) == 1 else payloads).encode("utf-8")
    try:
        status, data = http_request("POST", cfg["server"] + "/api/events", body, cfg["token"],
                                    timeouts[0], timeouts[1])
    except Exception as exc:
        trip_breaker(home, "%s: %s" % (type(exc).__name__, exc))
        return False, None, "net:%s" % type(exc).__name__
    if status == 200:
        rev = None
        try:
            reply = json_loads(data)
            rev = reply.get("rev") if isinstance(reply, dict) else None
        except Exception:
            pass
        return True, (rev if isinstance(rev, int) and not isinstance(rev, bool) else None), None
    if status >= 500:
        trip_breaker(home, "HTTP %d" % status)
    return False, None, "http:%d" % status


# ----------------------------------------------------------------------------------------------
# Per-session local state
#
#   state/sessions/<sid>/status.json   base status, detail, title, ... (atomic os.replace)
#   state/sessions/<sid>/sent.json     what the server got last (dedupe)
#   state/sessions/<sid>/agents/       one marker per active sub-agent (a~<agent_id>) or
#                                      pending sub-agent tool call (t~<ns>~<tool_use_id>)
#   state/sessions/<sid>/waits/        one marker per open prompt: p~ permission, q~ question
#                                      tool, n~ notification, e~ MCP elicitation
#
# Counting directory entries instead of read-modify-write on a counter makes concurrent hook
# processes (parallel sub-agents) race-free without locks.
# ----------------------------------------------------------------------------------------------
def session_dir(home, sid):
    name = safe_name(sid, 80)
    if name != sid:
        import zlib
        name = "%s-%08x" % (name[:70], zlib.crc32(sid.encode("utf-8")) & 0xFFFFFFFF)
    return os.path.join(home, "state", "sessions", name)


class Session(object):
    def __init__(self, home, sid, directory=None):
        self.sid = sid
        self.signature = None
        self.dir = directory or session_dir(home, sid)
        self.agents_dir = os.path.join(self.dir, "agents")
        self.waits_dir = os.path.join(self.dir, "waits")
        self.status_path = os.path.join(self.dir, "status.json")

    # -- files ---------------------------------------------------------------------------------
    def _signature(self):
        try:
            info = os.stat(self.status_path)
            return (info.st_mtime_ns, info.st_size, getattr(info, "st_ino", 0))
        except OSError:
            return None

    def load_status(self):
        status = read_json_file(self.status_path) or {}
        self.signature = self._signature() if status else None
        return status

    def save_status(self, status):
        ok = write_atomic(self.status_path, json_dumps(status))
        self.signature = self._signature() if ok else None
        return ok

    def current_status(self, known):
        """The status dict on disk; `known` is reused when the file did not change (saves a read)."""
        if known and self.signature is not None and self._signature() == self.signature:
            return known
        return self.load_status()

    # What the server got last is kept in a marker *name* (sent~<crc>~<rev>~<ms>): a listdir is
    # much cheaper than opening a file that another process has just written (on-access scan).
    def load_sent(self):
        best = {}
        for name in listdir(self.dir):
            parts = name.split("~")
            if parts[0] != "sent" or len(parts) != 4 or not parts[3].isdigit():
                continue
            at = int(parts[3]) / 1000.0
            if not best or at >= best["at"]:
                best = {"key": parts[1], "rev": int(parts[2]) if parts[2].isdigit() else None, "at": at}
        return best

    def save_sent(self, key, at, rev):
        stamp = int(at * 1000)
        name = "sent~%s~%s~%d" % (key_hash(key), rev if isinstance(rev, int) and rev >= 0 else "x", stamp)
        older = [n for n in listdir(self.dir) if n.startswith("sent~") and n != name
                 and n.rsplit("~", 1)[-1].isdigit() and int(n.rsplit("~", 1)[-1]) <= stamp]
        touch_marker(self.dir, name)
        for old in older:
            remove_file(os.path.join(self.dir, old))

    def destroy(self):
        rmtree(self.dir)

    # -- markers -------------------------------------------------------------------------------
    def agent_names(self):
        return [n for n in listdir(self.agents_dir) if n[:2] in AGENT_PREFIXES]

    def wait_names(self):
        return [n for n in listdir(self.waits_dir) if n[:2] in WAIT_PREFIXES]

    def add_wait(self, name):
        return touch_marker(self.waits_dir, name)

    def add_agent(self, name):
        return touch_marker(self.agents_dir, name)

    def remove_wait(self, name):
        return remove_file(os.path.join(self.waits_dir, name))

    def remove_agent(self, name):
        return remove_file(os.path.join(self.agents_dir, name))

    def clear_waits(self, predicate=None):
        changed = False
        for name in self.wait_names():
            if predicate is None or predicate(name):
                changed = self.remove_wait(name) or changed
        return changed

    def clear_agents(self):
        changed = False
        for name in self.agent_names():
            changed = self.remove_agent(name) or changed
        return changed

    def clear_stale_waits(self, akey, now_ns):
        """A new tool call of the same agent means its older prompts were answered or rejected."""
        limit = now_ns - int(WAIT_STALE_SECONDS * 1e9)

        def stale(name):
            parts = name.split("~")
            if parts[0] not in ("p", "q") or len(parts) < 4 or parts[1] != akey:
                return False
            try:
                return int(parts[2]) < limit
            except ValueError:
                return True

        return self.clear_waits(stale)

    def clear_agent_waits(self, akey):
        return self.clear_waits(lambda n: n[:2] in ("p~", "q~") and n.split("~")[1:2] == [akey])

    def finish_tool(self, akey, tool, tuid):
        """PostToolUse/PostToolUseFailure: resolve the prompts that belonged to this tool call."""
        changed = False
        names = sorted(self.wait_names())
        stool = safe_name(tool or "tool", 64)
        sid = safe_name(tuid, 64) if tuid else None
        permission_done = False
        for name in names:
            parts = name.split("~")
            kind = parts[0]
            if kind == "q" and sid and len(parts) >= 4 and parts[3] == sid:
                changed = self.remove_wait(name) or changed
            elif (kind == "p" and not permission_done and len(parts) >= 4 and parts[1] == akey
                  and parts[3] == stool):
                permission_done = self.remove_wait(name)
                changed = permission_done or changed
            elif kind == "n" or (kind == "e" and tool.startswith("mcp__")):
                changed = self.remove_wait(name) or changed
        if tool in AGENT_TOOLS and sid:
            for name in self.agent_names():
                if name.startswith("t~") and name.endswith("~" + sid):
                    changed = self.remove_agent(name) or changed
        return changed

    def claim_tool_marker(self):
        """SubagentStart: turn one pending sub-agent tool call into a real sub-agent (no double count)."""
        for name in sorted(n for n in self.agent_names() if n.startswith("t~")):
            if self.remove_agent(name):
                return True
        return False

    def reconcile_agents(self, background_tasks):
        """Stop: Claude Code lists the still running background work. Drop markers beyond that."""
        if not isinstance(background_tasks, list):
            return False
        running = sum(1 for task in background_tasks
                      if isinstance(task, dict) and task.get("type") in ("subagent", "teammate"))
        names = self.agent_names()
        excess = len(names) - running
        if excess <= 0:
            return False
        pending = sorted(n for n in names if n.startswith("t~"))
        real = sorted((n for n in names if n.startswith("a~")),
                      key=lambda n: mtime(os.path.join(self.agents_dir, n)))
        changed = False
        for name in (pending + real)[:excess]:
            changed = self.remove_agent(name) or changed
        return changed

    # -- view ----------------------------------------------------------------------------------
    def snapshot(self, cfg, status=None):
        """Current (payload, key) built from disk, or (None, None) if the session is gone."""
        status = self.load_status() if status is None else status
        if not status:
            return None, None
        effective, detail = effective_state(status.get("base"), status.get("detail"),
                                            bool(self.wait_names()))
        count = min(len(self.agent_names()), 999)
        title = status.get("title") or ""
        payload = make_payload(cfg, self.sid, effective, count, title, detail)
        return payload, make_key(cfg, effective, count, title, detail)


def effective_state(base, detail, waiting):
    status = "waiting" if waiting else (base if base in ("idle", "working") else "working")
    detail = detail if isinstance(detail, str) else ""
    return status, ("" if status == "idle" else detail)


def make_payload(cfg, sid, status, count, title, detail):
    return {"hostId": cfg["hostId"], "sessionId": sid, "status": status, "subAgentCount": count,
            "title": title, "detail": detail, "hostLabel": cfg["hostLabel"]}


def make_key(cfg, status, count, title, detail):
    return json_dumps([status, count, title, detail, cfg["hostId"], cfg["hostLabel"]])


def key_hash(key):
    import zlib  # built into CPython, no file access
    return "%08x" % (zlib.crc32(key.encode("utf-8")) & 0xFFFFFFFF)


def project_title(event, env):
    path = env.get("CLAUDE_PROJECT_DIR") or event.get("cwd") or ""
    if not isinstance(path, str):
        path = ""
    path = path.strip().rstrip("\\/")
    base = path.replace("\\", "/").rsplit("/", 1)[-1] if path else ""
    return clean_text(base or path, 80)


def agent_detail(tool, event):
    tool_input = event.get("tool_input")
    kind = tool_input.get("subagent_type") if isinstance(tool_input, dict) else None
    kind = clean_text(kind, 60) if isinstance(kind, str) else ""
    return clean_text("%s: %s" % (tool, kind) if kind else tool, 120)


# ----------------------------------------------------------------------------------------------
# Liveness of the Claude Code process (zombie cleanup when a terminal was closed hard)
# ----------------------------------------------------------------------------------------------
def pid_alive(pid):
    if IS_WIN:
        try:
            import _winapi
            handle = _winapi.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        except OSError as exc:
            return getattr(exc, "winerror", None) == 5  # access denied -> exists
        except Exception:
            return True
        try:
            return _winapi.GetExitCodeProcess(handle) == 259  # STILL_ACTIVE
        except Exception:
            return True
        finally:
            _winapi.CloseHandle(handle)
    try:
        os.kill(pid, 0)  # POSIX only: signal 0 just checks existence
    except ProcessLookupError:
        return False
    except OSError:
        return True
    return True


def session_dead(status):
    pid, hits = status.get("ppid"), status.get("ppidHits", 0)
    if not isinstance(pid, int) or pid <= 1 or not isinstance(hits, int) or hits < 2:
        return False  # parent PID not verified as the (stable) Claude Code process
    return not pid_alive(pid)


def other_sessions(home, exclude_dir):
    root = os.path.join(home, "state", "sessions")
    for name in listdir(root):
        directory = os.path.join(root, name)
        if directory != exclude_dir and os.path.isdir(directory):
            yield directory


def housekeeping(home, cfg, current, now):
    """SessionStart: prune stale session dirs (> 2 days) and sessions whose Claude Code is gone."""
    gone = []
    for directory in other_sessions(home, current.dir):
        status = read_json_file(os.path.join(directory, "status.json")) or {}
        age = now - max(mtime(directory), mtime(os.path.join(directory, "status.json")))
        if age > PRUNE_SECONDS or session_dead(status):
            if isinstance(status.get("sid"), str):
                gone.append({"hostId": status.get("host") or cfg["hostId"], "sessionId": status["sid"],
                             "status": "offline"})
            rmtree(directory)
    if gone and breaker_state(home, now) != "open":
        for start in range(0, len(gone), 64):
            if not post_events(home, cfg, gone[start:start + 64], HOOK_TIMEOUTS)[0]:
                break
    return len(gone)


def resync(home, cfg, current, now):
    """After a server restart or outage: re-send the state of all other live local sessions."""
    batch = []
    for directory in other_sessions(home, current.dir):
        status = read_json_file(os.path.join(directory, "status.json")) or {}
        sid = status.get("sid")
        if not isinstance(sid, str) or now - num(status.get("at")) > RESYNC_MAX_AGE:
            continue
        if session_dead(status):
            continue
        session = Session(home, sid, directory)
        payload, key = session.snapshot(cfg, status)
        if payload:
            batch.append((session, payload, key))
    sent = 0
    for start in range(0, len(batch), 64):
        part = batch[start:start + 64]
        ok, rev, _ = post_events(home, cfg, [p for _, p, _ in part], HOOK_TIMEOUTS)
        if not ok:
            break
        for session, _, key in part:
            session.save_sent(key, now, rev)
        sent += len(part)
    return sent


# ----------------------------------------------------------------------------------------------
# Hook event mapping
# ----------------------------------------------------------------------------------------------
def parse_hook_input(raw):
    if not raw:
        return None
    if len(raw) <= MAX_PARSE:
        try:
            obj = json_loads(raw)
            return obj if isinstance(obj, dict) else None
        except Exception:
            pass
    return _salvage_fields(raw[: 1 << 20])


def _salvage_fields(head):
    """Fallback for oversized/truncated input: pick the top-level string fields we need."""
    import re
    text = bytes(head).decode("utf-8", "replace")
    out = {}
    for key in ("hook_event_name", "session_id", "cwd", "tool_name", "tool_use_id", "agent_id",
                "notification_type", "source", "mcp_server_name"):
        match = re.search(r'"%s"\s*:\s*"((?:[^"\\]|\\.){0,512})"' % key, text)
        if match:
            try:
                out[key] = json_loads('"%s"' % match.group(1))
            except Exception:
                pass
    return out if "hook_event_name" in out and "session_id" in out else None


def process_event(event, cfg, home, env, now=None, ppid=None):
    """Apply one hook event to the local state and push the result. Returns a summary dict."""
    now = time.time() if now is None else float(now)
    now_ns = int(now * 1e9)
    name = event.get("hook_event_name")
    sid = event.get("session_id")
    if not isinstance(name, str) or not isinstance(sid, str):
        return {"skip": "fields"}
    sid = clean_text(sid, 64)
    if not sid or name not in HANDLED_EVENTS:
        return {"skip": name}
    session = Session(home, sid)
    info = {"event": name, "session": sid}

    if name == "SessionEnd":
        payload = {"hostId": cfg["hostId"], "sessionId": sid, "status": "offline"}
        state = breaker_state(home, now)
        if state == "open":
            info["post"] = "breaker"
        else:
            ok, _, error = post_events(home, cfg, [payload], SESSION_END_TIMEOUTS)
            info["post"] = "ok" if ok else error
            if ok and state == "expired":
                remove_file(breaker_path(home))
        info["payload"] = payload
        session.destroy()
        return info

    status = session.load_status()
    fresh = not status
    base0 = status.get("base")
    agents_before = set(session.agent_names())
    base, detail = base0, status.get("detail") or ""
    agent_id = event.get("agent_id")
    agent_id = agent_id if isinstance(agent_id, str) and agent_id else None
    akey = safe_name(agent_id, 48) if agent_id else "main"
    # events of (background) sub-agents must not wake a session that is idle at the prompt
    quiet = agent_id is not None and base0 == "idle"
    tool = clean_text(event.get("tool_name") if isinstance(event.get("tool_name"), str) else "", 120)
    tuid = event.get("tool_use_id") if isinstance(event.get("tool_use_id"), str) else ""
    changed = marks = supernova = reset = False

    if fresh or name == "SessionStart" or not status.get("title"):
        title = project_title(event, env)
        if title and title != status.get("title"):
            status["title"] = title
            changed = True

    if name == "SessionStart":
        if event.get("source") in RESET_SOURCES:
            reset = True
            base, detail = "idle", ""
            marks = session.clear_waits() | session.clear_agents()
        elif base is None:
            base = "working"  # e.g. "compact" happens in the middle of a turn
    elif name == "UserPromptSubmit":
        base, detail = "working", ""
        marks = session.clear_waits()
    elif name == "PreToolUse":
        marks = session.clear_stale_waits(akey, now_ns)
        if tool in INTERACTIVE_TOOLS:
            marks = session.add_wait("q~%s~%d~%s" % (akey, now_ns, safe_name(tuid or now_ns))) or marks
        elif tool in AGENT_TOOLS and tuid:
            marks = session.add_agent("t~%020d~%s" % (now_ns, safe_name(tuid))) or marks
        if not quiet:
            base = "working"
            detail = agent_detail(tool, event) if tool in AGENT_TOOLS else (tool or detail)
    elif name == "PermissionRequest":
        marks = session.add_wait("p~%s~%d~%s~%d" % (akey, now_ns, safe_name(tool or "tool"), os.getpid()))
        if tool and not quiet:
            detail = agent_detail(tool, event) if tool in AGENT_TOOLS else tool
    elif name in ("PostToolUse", "PostToolUseFailure"):
        marks = session.finish_tool(akey, tool, tuid)
        if not quiet:
            base = "working"
    elif name == "Notification":
        kind = event.get("notification_type")
        if kind in WAIT_NOTIFICATIONS:
            marks = session.add_wait("n~" + kind)
        elif kind == "idle_prompt":
            if cfg.get("idlePromptWaiting"):
                marks = session.add_wait("n~idle_prompt")
            else:
                base, detail = "idle", ""
                marks = session.clear_waits()
        else:
            info["skip"] = "notification:%s" % kind
            return info
    elif name == "SubagentStart":
        if agent_id:
            created = session.add_agent("a~" + akey)
            claimed = session.claim_tool_marker()
            marks = created or claimed
    elif name == "SubagentStop":
        if agent_id:
            marks = session.remove_agent("a~" + akey) | session.clear_agent_waits(akey)
    elif name == "Stop":
        marks = session.clear_waits() | session.reconcile_agents(event.get("background_tasks"))
        supernova = base0 != "idle"
        base, detail = "idle", ""
    elif name == "StopFailure":
        marks = session.clear_waits()
        base, detail = "idle", ""
    elif name in ("Elicitation", "ElicitationResult"):
        server = event.get("mcp_server_name")
        marker = "e~" + safe_name(server if isinstance(server, str) and server else "mcp")
        marks = session.add_wait(marker) if name == "Elicitation" else session.remove_wait(marker)

    if base is None:
        base = "working"
    for key, value in (("base", base), ("detail", detail), ("sid", sid), ("host", cfg["hostId"])):
        if status.get(key) != value:
            status[key] = value
            changed = True
    if ppid:
        if status.get("ppid") == ppid:
            if status.get("ppidHits", 0) < 2:
                status["ppidHits"] = 2
                changed = True
        else:
            status["ppid"], status["ppidHits"] = ppid, 1
            changed = True
    if changed:
        status["at"] = now
        session.save_status(status)

    payload, key = session.snapshot(cfg, status)
    if supernova:
        payload["status"], payload["detail"] = "supernova", ""
    info["payload"] = payload
    # Any change of the sub-agent markers is always sent (never deduped): together with the verify
    # step in deliver() this guarantees that the server ends with the final count under concurrency
    # (another process may have posted a transient count in between).
    force = supernova or (marks and set(session.agent_names()) != agents_before)
    deliver(home, cfg, session, status, payload, key, force, now, info)
    if reset:
        info["housekeeping"] = housekeeping(home, cfg, session, now)
    return info


def deliver(home, cfg, session, status, payload, key, force, now, info):
    """Dedupe, circuit breaker, POST, verify-after-POST and resync after outages/restarts."""
    sent = session.load_sent()
    if not force and sent.get("key") == key_hash(key) and now - num(sent.get("at")) < REFRESH_SECONDS:
        info["post"] = "dedupe"
        return
    state = breaker_state(home, now)
    if state == "open":
        info["post"] = "breaker"
        return
    ok, rev, error = post_events(home, cfg, [payload], HOOK_TIMEOUTS)
    if not ok:
        info["post"] = error
        return
    info["post"] = "ok"
    previous_rev = sent.get("rev")
    session.save_sent(key, time.time(), rev)  # stamp = when the server answered, not event time
    # Concurrent hook processes may have changed the state while we were sending, and their
    # POSTs may have been processed before ours: re-check and send the newest state again.
    for _ in range(2):
        status = session.current_status(status)
        current, current_key = session.snapshot(cfg, status)
        if current is None or current_key == key:
            break
        ok, rev2, _ = post_events(home, cfg, [current], HOOK_TIMEOUTS)
        if not ok:
            break
        key = current_key
        session.save_sent(key, time.time(), rev2)
        info["post"] = "ok+verify"
    restarted = isinstance(rev, int) and isinstance(previous_rev, int) and rev < previous_rev
    if state == "expired":
        remove_file(breaker_path(home))
    if state == "expired" or restarted:
        info["resync"] = resync(home, cfg, session, now)


def run_hook(raw, env=None, now=None, ppid=None):
    """Hook entry without process exit (used by hook_main and the tests). Never raises."""
    env = os.environ if env is None else env
    info = {}
    try:
        if truthy(env.get("AU_DISABLE")):
            return {"skip": "disabled"}
        home = reporter_home(env)
        started = time.perf_counter()
        try:
            event = parse_hook_input(raw)
            if event is None:
                info = {"skip": "input"}
            else:
                cfg = load_config(home, env)
                if not cfg["server"]:
                    info = {"skip": "no server configured"}
                else:
                    info = process_event(event, cfg, home, env, now, ppid)
        except Exception as exc:  # never disturb Claude Code
            info = {"error": "%s: %s" % (type(exc).__name__, exc)}
        if truthy(env.get("AU_DEBUG")):
            payload = info.get("payload") or {}
            write_log(home, "%s sid=%s status=%s agents=%s post=%s resync=%s skip=%s error=%s %.1f ms" % (
                info.get("event"), (info.get("session") or "")[:8], payload.get("status"),
                payload.get("subAgentCount"), info.get("post"), info.get("resync"), info.get("skip"),
                info.get("error"), (time.perf_counter() - started) * 1000))
    except BaseException as exc:  # noqa: B902
        info = {"error": repr(exc)}
    return info


class _NullWriter(object):
    def write(self, data):
        return len(data)

    def flush(self):
        pass

    def isatty(self):
        return False


def _read_stdin():
    stream = getattr(sys.stdin, "buffer", None) or sys.stdin
    if stream is None:
        return b""
    try:
        if stream.isatty():
            return b""
    except Exception:
        pass
    chunks, total = [], 0
    while total < MAX_STDIN:
        block = stream.read(1 << 20)
        if not block:
            break
        if isinstance(block, str):
            block = block.encode("utf-8", "replace")
        chunks.append(block)
        total += len(block)
    return b"".join(chunks)


def hook_main(argv=None):
    """Claude Code hook: stdin JSON -> local state -> POST. Silent, always exit code 0."""
    try:
        sys.stdout = _NullWriter()  # some events inject stdout into Claude's context
        sys.stderr = _NullWriter()
    except Exception:
        pass
    try:
        argv = sys.argv[2:] if argv is None else argv
        ppid = None if "--via-shell" in argv else os.getppid()  # shell form: parent is a shell
        run_hook(_read_stdin(), os.environ, ppid=ppid)
    except BaseException:  # noqa: B902
        pass
    finally:
        os._exit(0)


# ----------------------------------------------------------------------------------------------
# Installer helpers
# ----------------------------------------------------------------------------------------------
LAUNCHER_SOURCE = '''"""Agent Universe: Claude Code hook launcher (generated by universe_reporter.py install).

Imports the reporter as a module so Python reuses its cached bytecode (__pycache__); running
the large script directly would recompile it on every hook run (~30 ms on Windows).
"""
import os
import sys

try:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from universe_reporter import hook_main
except BaseException:
    os._exit(0)  # never disturb Claude Code
hook_main(sys.argv[2:])
'''


class SettingsError(Exception):
    pass


def is_own_handler(handler):
    if not isinstance(handler, dict):
        return False
    parts = [handler.get("command")]
    if isinstance(handler.get("args"), list):
        parts += handler["args"]
    return any(isinstance(p, str) and SCRIPT_BASENAME in p for p in parts)


def shell_quote(path, windows):
    """Quote for `sh -c` / Git Bash (Claude Code's shell form). Windows paths get forward slashes."""
    if windows:
        path = path.replace("\\", "/")
    if path and all(ch.isalnum() or ch in "_./:@%+=,-" for ch in path):
        return path
    return "'" + path.replace("'", "'\\''") + "'"


def hook_handler(event, python, script, form, version=None, windows=IS_WIN):
    if form == "exec":
        handler = {"type": "command", "command": python, "args": ["-I", "-S", script, "hook"]}
    else:
        handler = {"type": "command", "command": "%s -I -S %s hook --via-shell" % (
            shell_quote(python, windows), shell_quote(script, windows))}
        if version and version >= ON_FAILURE_MIN_VERSION:
            handler["onFailure"] = "continue"
    if event != "SessionEnd":  # keep Claude Code's 1.5 s exit budget for SessionEnd
        handler["timeout"] = HOOK_TIMEOUT_SECONDS
    return handler


def build_hooks_block(python, script, form, version=None, windows=IS_WIN):
    block = {}
    for event, matcher in HOOK_EVENTS:
        group = {}
        if matcher:
            group["matcher"] = matcher
        group["hooks"] = [hook_handler(event, python, script, form, version, windows)]
        block[event] = [group]
    return block


def strip_own_hooks(settings):
    """Remove our handlers from a settings dict in place. Returns the number removed."""
    hooks = settings.get("hooks")
    if hooks is None:
        return 0
    if not isinstance(hooks, dict):
        raise SettingsError("The \"hooks\" entry in the settings file is not a JSON object.")
    removed = 0
    for event in list(hooks):
        groups = hooks[event]
        if not isinstance(groups, list):
            continue
        kept, removed_here = [], 0
        for group in groups:
            handlers = group.get("hooks") if isinstance(group, dict) else None
            if not isinstance(handlers, list):
                kept.append(group)
                continue
            own = [h for h in handlers if is_own_handler(h)]
            if not own:
                kept.append(group)
                continue
            removed_here += len(own)
            rest = [h for h in handlers if not is_own_handler(h)]
            if rest:
                group = dict(group)
                group["hooks"] = rest
                kept.append(group)
        if removed_here:
            removed += removed_here
            if kept:
                hooks[event] = kept
            else:
                del hooks[event]
    if removed and not hooks:
        del settings["hooks"]
    return removed


def merge_hooks(settings, block):
    hooks = settings.setdefault("hooks", {})
    if not isinstance(hooks, dict):
        raise SettingsError("The \"hooks\" entry in the settings file is not a JSON object.")
    for event, groups in block.items():
        current = hooks.get(event)
        if current is None:
            hooks[event] = list(groups)
        elif isinstance(current, list):
            current.extend(groups)
        else:
            raise SettingsError("hooks.%s in the settings file is not a list." % event)
    return settings


def count_own_hooks(settings):
    hooks = settings.get("hooks") if isinstance(settings, dict) else None
    if not isinstance(hooks, dict):
        return 0
    events = 0
    for groups in hooks.values():
        if isinstance(groups, list) and any(
                isinstance(g, dict) and isinstance(g.get("hooks"), list)
                and any(is_own_handler(h) for h in g["hooks"]) for g in groups):
            events += 1
    return events


def default_settings_path():
    custom = (os.environ.get("CLAUDE_CONFIG_DIR") or "").strip()
    base = os.path.expanduser(custom) if custom else os.path.join(os.path.expanduser("~"), ".claude")
    return os.path.join(base, "settings.json")


def load_settings(path):
    """-> (dict, original bytes or None). Raises SettingsError for unreadable/invalid files."""
    import json
    try:
        with open(path, "rb") as handle:
            raw = handle.read()
    except FileNotFoundError:
        return {}, None
    except OSError as exc:
        raise SettingsError("Settings file %s is not readable: %s" % (path, exc))
    if not raw.strip():
        return {}, raw
    try:
        data = json.loads(raw.decode("utf-8-sig"))
    except ValueError as exc:
        raise SettingsError("Settings file %s is not valid JSON (%s). Please repair it first – "
                            "nothing was changed." % (path, exc))
    if not isinstance(data, dict):
        raise SettingsError("Settings file %s does not contain a JSON object." % path)
    return data, raw


def dump_settings(settings):
    import json
    return json.dumps(settings, indent=2, ensure_ascii=False) + "\n"


def backup_file(path, raw):
    stamp = time.strftime("%Y%m%d-%H%M%S")
    target, n = "%s.bak-%s" % (path, stamp), 1
    while os.path.exists(target):
        target, n = "%s.bak-%s-%d" % (path, stamp, n), n + 1
    with open(target, "wb") as handle:
        handle.write(raw)
    return target


def write_settings(path, settings, raw):
    """Backup first (if the file existed), then atomic replace. Returns the backup path."""
    backup = backup_file(path, raw) if raw is not None else None
    target = os.path.realpath(path)  # keep a symlinked settings.json (dotfile managers) a symlink
    os.makedirs(os.path.dirname(target), exist_ok=True)
    tmp = "%s.%d.tmp" % (target, os.getpid())
    with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(dump_settings(settings))
    try:
        os.chmod(tmp, os.stat(target).st_mode & 0o7777)  # keep the original permissions
    except OSError:
        pass
    os.replace(tmp, target)
    return backup


def detect_claude_version():
    import re
    import shutil
    import subprocess
    exe = shutil.which("claude")
    if not exe:
        return None
    try:
        out = subprocess.run([exe, "--version"], capture_output=True, text=True, timeout=20).stdout
    except Exception:
        return None
    match = re.search(r"(\d+)\.(\d+)\.(\d+)", out or "")
    return tuple(int(x) for x in match.groups()) if match else None


def interpreter_path(explicit=None):
    if explicit:
        return os.path.abspath(explicit)
    exe = sys.executable
    base = getattr(sys, "_base_executable", None)  # prefer the base interpreter over a venv
    if getattr(sys, "base_prefix", sys.prefix) != sys.prefix and base and os.path.isfile(base):
        exe = base
    return os.path.abspath(exe)


def resolve_form(form, out):
    version = None
    if form == "auto":
        version = detect_claude_version()
        if version and version < EXEC_FORM_MIN_VERSION:
            out("Note: Claude Code %s does not support the exec form (\"args\") yet – using the shell form. "
                "Updating to >= 2.1.139 is recommended." % ".".join(map(str, version)))
            return "shell", version
        return "exec", version
    return form, version


# ----------------------------------------------------------------------------------------------
# CLI
# ----------------------------------------------------------------------------------------------
STATUS_TEXT = {"idle": "idle", "working": "working", "waiting": "waiting for input",
               "supernova": "supernova (task completed)", "offline": "offline"}


def build_parser():
    import argparse
    parser = argparse.ArgumentParser(
        prog="universe_reporter.py",
        description="Agent Universe – reports coding-agent sessions to the dashboard.")
    sub = parser.add_subparsers(dest="command", title="commands", metavar="COMMAND")

    def connection_args(p):
        p.add_argument("--server", help="server address, e.g. http://localhost:8090")
        p.add_argument("--token", help="token, if the server requires AU_TOKEN")
        p.add_argument("--host-id", dest="host_id", help="machine ID (default: computer name in lower case)")
        p.add_argument("--host-label", dest="host_label", help="display name of the machine (max. 40 characters)")

    p = sub.add_parser("send", help="send a single status update (for any agent or script)",
                       description="Sends a status update to POST /api/events.")
    p.add_argument("--status", required=True,
                   help="idle | working | waiting | supernova | offline (aliases such as done, busy, input …)")
    p.add_argument("--session", help="session ID, e.g. terminal_tab_4 (default: $AU_SESSION)")
    p.add_argument("--agents", type=int, help="number of active sub-agents (0–999)")
    p.add_argument("--title", help="display title, e.g. the project folder (empty = clear)")
    p.add_argument("--detail", help="current activity, e.g. a tool name (empty = clear)")
    connection_args(p)
    p.add_argument("--timeout", type=float, default=CLI_TIMEOUTS[1], help="time limit in seconds (default 8)")

    p = sub.add_parser("hook", help="Claude Code hook (reads the hook JSON from stdin, prints nothing)")
    p.add_argument("--via-shell", action="store_true", help=argparse.SUPPRESS)

    p = sub.add_parser("install", help="add the hooks to Claude Code",
                       description="Copies the script to ~/.agent-universe/, writes config.json and "
                                   "adds the hooks to ~/.claude/settings.json (with a backup).")
    connection_args(p)
    p.add_argument("--settings", help="path of the Claude Code settings file (default ~/.claude/settings.json)")
    p.add_argument("--dry-run", action="store_true",
                   help="write nothing, only print the resulting settings.json")
    p.add_argument("--form", choices=("auto", "exec", "shell"), default="auto",
                   help="hook form: exec (args, no shell; default since Claude Code 2.1.139) or shell")
    p.add_argument("--python", help="Python interpreter for the hooks (default: this interpreter)")
    p.add_argument("--idle-prompt-waiting", action="store_true",
                   help="show the idle_prompt notification as 'waiting' (default: 'idle')")

    p = sub.add_parser("uninstall", help="remove our hook entries again")
    p.add_argument("--settings", help="path of the Claude Code settings file")
    p.add_argument("--purge", action="store_true",
                   help="also delete the script, config.json, state and log from ~/.agent-universe")
    p.add_argument("--dry-run", action="store_true", help="write nothing, only print the result")

    p = sub.add_parser("print-config", help="print the hooks block for a manual installation")
    p.add_argument("--form", choices=("exec", "shell"), default="exec", help="hook form (default exec)")
    p.add_argument("--python", help="Python interpreter (default: this interpreter)")
    p.add_argument("--script", help="path of the script (default: the installed copy)")

    p = sub.add_parser("status", help="show the configuration and check the server")
    connection_args(p)
    p.add_argument("--settings", help="path of the Claude Code settings file")
    return parser


def _setup_console():
    """Real consoles get Unicode from Python anyway; pipes and Git Bash get UTF-8."""
    for stream in (sys.stdout, sys.stderr):
        try:
            if stream.isatty():
                stream.reconfigure(errors="replace")
            else:
                stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def _err(message):
    print(message, file=sys.stderr)


def _server_error_text(data):
    try:
        reply = json_loads(data)
        if isinstance(reply, dict) and isinstance(reply.get("error"), str):
            return reply["error"]
    except Exception:
        pass
    return clean_text(bytes(data[:200]).decode("utf-8", "replace"), 200)


def cmd_send(args):
    home = reporter_home()
    cfg = load_config(home, os.environ, {"server": args.server, "token": args.token,
                                         "hostId": args.host_id, "hostLabel": args.host_label})
    if not cfg["server"]:
        _err("Error: no server configured. Use --server, AU_SERVER or 'install'.")
        return 2
    session = clean_text(args.session or os.environ.get("AU_SESSION") or "", 64)
    if not session:
        _err("Error: --session is missing (or set AU_SESSION).")
        return 2
    if args.agents is not None and not 0 <= args.agents <= 999:
        _err("Error: --agents must be between 0 and 999.")
        return 2
    payload = {"hostId": cfg["hostId"], "sessionId": session, "status": args.status.strip().lower(),
               "hostLabel": cfg["hostLabel"]}
    if args.agents is not None:
        payload["subAgentCount"] = args.agents
    if args.title is not None:
        payload["title"] = clean_text(args.title, 80)
    if args.detail is not None:
        payload["detail"] = clean_text(args.detail, 120)
    timeout = max(0.5, args.timeout)
    try:
        status, data = http_request("POST", cfg["server"] + "/api/events", json_dumps(payload).encode("utf-8"),
                                    cfg["token"], min(CLI_TIMEOUTS[0], timeout), timeout)
    except Exception as exc:
        _err("Error: server %s is not reachable (%s)." % (cfg["server"], exc))
        return 1
    if status != 200:
        _err("Error: the server answered with HTTP %d: %s" % (status, _server_error_text(data)))
        return 1
    rev = None
    try:
        rev = json_loads(data).get("rev")
    except Exception:
        pass
    extra = " · %d sub-agent(s)" % args.agents if args.agents is not None else ""
    print("OK: %s / %s -> %s%s (rev %s)" % (cfg["hostId"], session,
                                             STATUS_TEXT.get(payload["status"], payload["status"]), extra, rev))
    return 0


def check_health(server, token=""):
    """-> (ok, text)"""
    try:
        status, data = http_request("GET", server + "/api/health", None, token, *CLI_TIMEOUTS)
    except Exception as exc:
        return False, "not reachable (%s)" % exc
    if status != 200:
        return False, "HTTP %d: %s" % (status, _server_error_text(data))
    try:
        info = json_loads(data)
    except Exception:
        return False, "unexpected response (not JSON) – is Agent Universe really running there?"
    if not isinstance(info, dict) or info.get("status") != "ok":
        return False, "unexpected response: %s" % clean_text(str(info), 200)
    uptime = int(num(info.get("uptime")))
    return True, ("OK – version %s, %s active machine(s), %s session(s), %s dashboard(s) connected, "
                  "uptime %d h %02d min" % (info.get("version"), info.get("hosts"), info.get("sessions"),
                                               info.get("clients"), uptime // 3600, uptime % 3600 // 60))


def cmd_status(args):
    home = reporter_home()
    cfg = load_config(home, os.environ, {"server": args.server, "token": args.token,
                                         "hostId": args.host_id, "hostLabel": args.host_label})
    src = cfg["_sources"]
    settings_path = os.path.abspath(args.settings or default_settings_path())
    print("Agent Universe – reporter %s" % VERSION)
    print("  Data folder:    %s" % home)
    print("  Configuration:  %s (%s)" % (cfg["_path"], "found" if cfg["_exists"] else "missing"))
    print("  Server:         %s  [%s]" % (cfg["server"] or "– not set –", src["server"]))
    print("  Token:          %s" % ("set [%s]" % src["token"] if cfg["token"] else "not set"))
    print("  Host ID:        %s  [%s]" % (cfg["hostId"], src["hostId"]))
    print("  Host label:     %s  [%s]" % (cfg["hostLabel"], src["hostLabel"]))
    script = os.path.join(home, SCRIPT_BASENAME + ".py")
    print("  Script:         %s (%s)" % (script, "installed" if os.path.isfile(script) else "missing"))
    try:
        settings, _ = load_settings(settings_path)
        count = count_own_hooks(settings)
        print("  Hooks:          %s" % ("%d events in %s" % (count, settings_path) if count
                                        else "not installed in %s" % settings_path))
    except SettingsError as exc:
        print("  Hooks:          %s" % exc)
    sessions = list(other_sessions(home, None))
    print("  Local sessions: %d" % len(sessions))
    state = breaker_state(home)
    if state == "open":
        left = BREAKER_SECONDS - (time.time() - mtime(breaker_path(home)))
        reason = (read_bytes(breaker_path(home)) or b"").decode("utf-8", "replace")
        print("  Network pause:  active, %d s left (last error: %s)" % (max(0, left), reason))
    else:
        print("  Network pause:  inactive")
    if not cfg["server"]:
        print("No server configured – please run 'install --server URL'.")
        return 1
    ok, text = check_health(cfg["server"], cfg["token"])
    print("Server check (GET /api/health): %s" % text)
    return 0 if ok else 1


def cmd_print_config(args):
    home = reporter_home()
    script = os.path.abspath(args.script) if args.script else os.path.join(home, LAUNCHER_NAME)
    block = build_hooks_block(interpreter_path(args.python), script, args.form)
    print(dump_settings({"hooks": block}), end="")
    return 0


def cmd_install(args):
    import shutil
    home = reporter_home()
    out = (lambda m: print(m, file=sys.stderr)) if args.dry_run else print
    existing = read_json_file(os.path.join(home, "config.json")) or {}
    server = normalize_server(args.server) if args.server else existing.get("server", "")
    if not server:
        _err("Error: --server is missing, e.g. --server http://localhost:8090")
        return 2
    try:
        split_url(server)
    except ValueError as exc:
        _err("Error: invalid server address %r: %s" % (server, exc))
        return 2
    config = dict(existing)
    config["server"] = server
    for key, value in (("token", args.token), ("hostId", args.host_id), ("hostLabel", args.host_label)):
        if value is not None:
            if value.strip():
                config[key] = value.strip()
            else:
                config.pop(key, None)
    if args.idle_prompt_waiting:
        config["idlePromptWaiting"] = True

    settings_path = os.path.abspath(args.settings or default_settings_path())
    try:
        settings, raw = load_settings(settings_path)
        form, version = resolve_form(args.form, out)
        python = interpreter_path(args.python)
        script = os.path.join(home, SCRIPT_BASENAME + ".py")
        launcher = os.path.join(home, LAUNCHER_NAME)
        removed = strip_own_hooks(settings)
        merge_hooks(settings, build_hooks_block(python, launcher, form, version))
    except SettingsError as exc:
        _err("Error: %s" % exc)
        return 1

    if args.dry_run:
        out("Dry run – nothing is written. Resulting %s:" % settings_path)
        print(dump_settings(settings), end="")
        return 0

    os.makedirs(home, exist_ok=True)
    source = os.path.abspath(__file__)
    if os.path.normcase(source) != os.path.normcase(os.path.abspath(script)):
        shutil.copyfile(source, script)
    write_atomic(launcher, LAUNCHER_SOURCE)
    try:  # precompile so that even the first hook run uses cached bytecode
        import py_compile
        py_compile.compile(script, doraise=False, quiet=2)
    except Exception:
        pass
    import json
    write_atomic(os.path.join(home, "config.json"), json.dumps(config, indent=2, ensure_ascii=False) + "\n")
    if not IS_WIN:
        try:
            os.chmod(os.path.join(home, "config.json"), 0o600)
        except OSError:
            pass
    try:
        backup = write_settings(settings_path, settings, raw)
    except OSError as exc:
        _err("Error: settings file %s could not be written: %s" % (settings_path, exc))
        return 1
    print("Agent Universe – installation")
    print("  Script:          %s (+ launcher %s)" % (script, LAUNCHER_NAME))
    print("  Python:          %s" % python)
    print("  Configuration:   %s" % os.path.join(home, "config.json"))
    print("  Server:          %s" % server)
    print("  Hook form:       %s" % ("exec (no shell)" if form == "exec" else "shell"))
    print("  Settings:        %s (%d events%s)" % (
        settings_path, len(HOOK_EVENTS), ", old entries replaced" if removed else ""))
    print("  Backup:          %s" % (backup or "– (the file was new)"))
    ok, text = check_health(server, config.get("token", ""))
    print("  Server check:    %s" % text)
    if not ok:
        print("  Note: the hooks are active anyway; while the server is missing, the reporter pauses for "
              "%d s after each failure and does not slow down Claude Code." % BREAKER_SECONDS)
    print("Done. Claude Code picks up changed settings automatically, in new sessions at the latest.")
    print("Check: \"%s\" \"%s\" status" % (python, script))
    return 0


def cmd_uninstall(args):
    home = reporter_home()
    out = (lambda m: print(m, file=sys.stderr)) if args.dry_run else print
    settings_path = os.path.abspath(args.settings or default_settings_path())
    try:
        settings, raw = load_settings(settings_path)
        removed = strip_own_hooks(settings)
    except SettingsError as exc:
        _err("Error: %s" % exc)
        return 1
    if args.dry_run:
        out("Dry run – nothing is written. %d of our hook entries would be removed. Result:"
            % removed)
        print(dump_settings(settings), end="")
        return 0
    if removed:
        try:
            backup = write_settings(settings_path, settings, raw)
        except OSError as exc:
            _err("Error: %s could not be written: %s" % (settings_path, exc))
            return 1
        out("Removed %d Agent Universe hooks from %s (backup: %s)." % (removed, settings_path, backup))
    else:
        out("No Agent Universe hooks found in %s – nothing changed." % settings_path)
    if args.purge:
        cfg = load_config(home, os.environ)
        if cfg["server"]:  # take our sessions off the dashboard right away
            gone = []
            for directory in other_sessions(home, None):
                status = read_json_file(os.path.join(directory, "status.json")) or {}
                if isinstance(status.get("sid"), str):
                    gone.append({"hostId": status.get("host") or cfg["hostId"], "sessionId": status["sid"],
                                 "status": "offline"})
            if gone:
                post_events(home, cfg, gone[:64], (1.0, 2.0))
        for name in (SCRIPT_BASENAME + ".py", LAUNCHER_NAME, "config.json", "reporter.log", "reporter.log.1"):
            remove_file(os.path.join(home, name))
        rmtree(os.path.join(home, "state"))
        cache = os.path.join(home, "__pycache__")
        for name in listdir(cache):
            if name.startswith(SCRIPT_BASENAME):
                remove_file(os.path.join(cache, name))
        try:
            os.rmdir(cache)
        except OSError:
            pass
        try:
            os.rmdir(home)
            out("Deleted folder %s." % home)
        except OSError:
            out("Deleted our files in %s (the folder still contains other files)." % home)
    return 0


def main(argv=None):
    argv = sys.argv[1:] if argv is None else list(argv)
    if argv[:1] == ["hook"]:
        hook_main(argv[1:])
    _setup_console()
    parser = build_parser()
    args = parser.parse_args(argv)
    handlers = {"send": cmd_send, "install": cmd_install, "uninstall": cmd_uninstall,
                "print-config": cmd_print_config, "status": cmd_status}
    if args.command not in handlers:
        parser.print_help()
        return 2
    try:
        return handlers[args.command](args)
    except KeyboardInterrupt:
        _err("Cancelled.")
        return 130


if __name__ == "__main__":
    if sys.argv[1:2] == ["hook"]:  # fast path: no argparse
        hook_main(sys.argv[2:])
    sys.exit(main())
