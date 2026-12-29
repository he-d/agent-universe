"""Tests for server.py (standard library only); run: python -m unittest discover -s tests -v."""

import asyncio
import base64
import errno
import gzip
import hashlib
import http.client
import json
import logging
import os
import random
import socket
import struct
import sys
import tempfile
import threading
import time
import unittest
import zlib
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server  # noqa: E402

logging.getLogger("agent-universe").addHandler(logging.NullHandler())

T0 = 1_764_884_400_000


class FakeClock:
    def __init__(self, start=T0):
        self.now = start

    def __call__(self):
        return self.now

    def advance(self, ms):
        self.now += ms


def item(**fields):
    base = {"hostId": "machine_1", "sessionId": "tab_1", "status": "working"}
    base.update(fields)
    return base


def apply(universe, *items):
    return universe.apply(server.parse_payload(list(items)))


def kinds(events):
    return [event["kind"] for event in events]


def make_web(root):
    web = root / "web"
    for folder in ("js", "css", "dev"):
        (web / folder).mkdir(parents=True)
    (web / "index.html").write_bytes(b"<!doctype html><title>Agent Universe</title><script type=module src=js/app.js>"
                                     b"</script>")
    (web / "js" / "app.js").write_bytes(b"export const answer = 42;\n" * 40)
    (web / "css" / "style.css").write_bytes(b"body { color: #fff; background: #000; }\n" * 60)
    (web / "dev" / "index.html").write_bytes(b"<!doctype html><title>Dev</title>")
    (web / "favicon.svg").write_bytes(b"<svg xmlns='http://www.w3.org/2000/svg'/>")
    (web / ".secret.txt").write_bytes(b"secret")
    (web / "js" / ".hidden.js").write_bytes(b"secret")
    (web / "notes.md").write_bytes(b"# notes")
    (root / "outside.txt").write_bytes(b"outside secret")
    return web


class LiveServer:
    """Runs AgentUniverseServer on 127.0.0.1 with an ephemeral port in a background event loop."""

    def __init__(self, test, root=None, **overrides):
        if root is None:
            temp = tempfile.TemporaryDirectory()
            test.addCleanup(temp.cleanup)
            root = Path(temp.name)
            make_web(root)
        self.root = root
        settings = {"host": "127.0.0.1", "port": 0, "data_file": root / "data" / "hosts.json",
                    "web_dir": root / "web"}
        settings.update(overrides)
        self.config = server.Config(**settings)
        self.loop = asyncio.new_event_loop()
        self.thread = threading.Thread(target=self.loop.run_forever, daemon=True)
        self.thread.start()
        self.app = server.AgentUniverseServer(self.config)
        self.closed = False
        try:
            self.run(self.app.start())
        except BaseException:
            self.close()
            raise
        self.port = self.app.port
        test.addCleanup(self.close)

    def run(self, coroutine, timeout=10):
        return asyncio.run_coroutine_threadsafe(coroutine, self.loop).result(timeout)

    def call(self, function, *args):
        async def wrapper():
            return function(*args)
        return self.run(wrapper())

    def close(self):
        if self.closed:
            return
        self.closed = True
        try:
            self.run(self.app.stop())
        finally:
            self.loop.call_soon_threadsafe(self.loop.stop)
            self.thread.join(5)
            self.loop.close()

    def request(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            if isinstance(body, (dict, list)):
                body = json.dumps(body)
            if isinstance(body, str):
                body = body.encode("utf-8")
            connection.request(method, path, body=body, headers=dict(headers or {}))
            response = connection.getresponse()
            data = response.read()
            return response.status, {k.lower(): v for k, v in response.getheaders()}, data
        finally:
            connection.close()

    def post(self, payload, headers=None):
        status, response_headers, data = self.request("POST", "/api/events", payload, headers)
        return status, response_headers, json.loads(data) if data else None

    def raw(self, data):
        """Send raw bytes and read until the server closes the connection."""
        with socket.create_connection(("127.0.0.1", self.port), timeout=5) as sock:
            sock.sendall(data)
            chunks = []
            while True:
                chunk = sock.recv(65536)
                if not chunk:
                    break
                chunks.append(chunk)
        return b"".join(chunks)


class WsTestClient:
    """Minimal RFC 6455 client: masked frames out, unmasked frames in."""

    def __init__(self, port, origin=None, headers=None, key=None, timeout=5):
        self.sock = socket.create_connection(("127.0.0.1", port), timeout=timeout)
        self.key = key or base64.b64encode(os.urandom(16)).decode("ascii")
        lines = ["GET /ws HTTP/1.1", f"Host: 127.0.0.1:{port}", "Upgrade: websocket",
                 "Connection: keep-alive, Upgrade", f"Sec-WebSocket-Key: {self.key}", "Sec-WebSocket-Version: 13"]
        if origin:
            lines.append(f"Origin: {origin}")
        lines.extend(f"{name}: {value}" for name, value in (headers or {}).items())
        self.sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("latin-1"))
        self.buffer = b""
        while b"\r\n\r\n" not in self.buffer:
            self._fill()
        head, self.buffer = self.buffer.split(b"\r\n\r\n", 1)
        status_line, *header_lines = head.decode("latin-1").split("\r\n")
        self.status = int(status_line.split()[1])
        self.headers = {}
        for line in header_lines:
            name, _, value = line.partition(":")
            self.headers[name.strip().lower()] = value.strip()
        self.body = b""
        if self.status != 101:
            self.body = self._read(int(self.headers.get("content-length", "0")))

    def _fill(self):
        chunk = self.sock.recv(65536)
        if not chunk:
            raise EOFError("connection closed")
        self.buffer += chunk

    def _read(self, size):
        while len(self.buffer) < size:
            self._fill()
        data, self.buffer = self.buffer[:size], self.buffer[size:]
        return data

    def recv_frame(self):
        first, second = self._read(2)
        assert not second & 0x80, "server frames must not be masked"
        length = second & 0x7F
        if length == 126:
            (length,) = struct.unpack("!H", self._read(2))
        elif length == 127:
            (length,) = struct.unpack("!Q", self._read(8))
        return bool(first & 0x80), first & 0x0F, self._read(length)

    def recv_json(self):
        """Next text message as JSON; protocol pings are answered and skipped."""
        while True:
            _, opcode, payload = self.recv_frame()
            if opcode == 0x9:
                self.send_frame(0xA, payload)
                continue
            if opcode == 0x1:
                return json.loads(payload)
            raise AssertionError(f"unexpected opcode {opcode}")

    def recv_until(self, predicate, limit=20):
        for _ in range(limit):
            message = self.recv_json()
            if predicate(message):
                return message
        raise AssertionError("expected message not received")

    def send_frame(self, opcode, payload=b"", fin=True, mask=True, length=None):
        length = len(payload) if length is None else length
        head = bytes([(0x80 if fin else 0) | opcode])
        mask_bit = 0x80 if mask else 0
        if length < 126:
            head += bytes([mask_bit | length])
        elif length < 65536:
            head += bytes([mask_bit | 126]) + struct.pack("!H", length)
        else:
            head += bytes([mask_bit | 127]) + struct.pack("!Q", length)
        if mask:
            key = os.urandom(4)
            payload = bytes(byte ^ key[index % 4] for index, byte in enumerate(payload))
            head += key
        self.sock.sendall(head + payload)

    def send_json(self, value):
        self.send_frame(0x1, json.dumps(value).encode("utf-8"))

    def expect_close(self, code):
        while True:
            _, opcode, payload = self.recv_frame()
            if opcode == 0x8:
                break
        assert struct.unpack("!H", payload[:2])[0] == code, payload
        return payload

    def expect_eof(self):
        try:
            while True:
                self._fill()
        except (EOFError, ConnectionError):
            return True

    def close(self):
        self.sock.close()


# --------------------------------------------------------------------------------------- unit tests

class ValidationTests(unittest.TestCase):
    def test_minimal_payload_and_trimming(self):
        update = server.parse_payload({"hostId": " machine_ 1 ", "sessionId": "\ttab_4\n", "status": " Working "})[0]
        self.assertEqual((update.host_id, update.session_id, update.status), ("machine_ 1", "tab_4", "working"))
        self.assertIsNone(update.sub_agents)
        self.assertIsNone(update.title)
        self.assertIsNone(update.host_label)

    def test_invalid_payloads(self):
        cases = {
            "missing hostId": {"sessionId": "a", "status": "idle"},
            "null hostId": item(hostId=None),
            "number hostId": item(hostId=7),
            "blank hostId": item(hostId="   "),
            "long hostId": item(hostId="h" * 65),
            "control char": item(sessionId="tab\x01"),
            "newline inside": item(sessionId="tab\nx"),
            "DEL": item(hostId="a\x7fb"),
            "C1 control": item(title="a\x85b"),
            "surrogate": item(title="a\ud800b"),
            "missing status": {"hostId": "a", "sessionId": "b"},
            "status number": item(status=5),
            "unknown status": item(status="sleeping"),
            "bool as int": item(subAgentCount=True),
            "string count": item(subAgentCount="3"),
            "float count": item(subAgentCount=3.0),
            "negative count": item(subAgentCount=-1),
            "count too big": item(subAgentCount=1000),
            "title too long": item(title="t" * 81),
            "detail too long": item(detail="d" * 121),
            "label too long": item(hostLabel="l" * 41),
            "title not text": item(title=7),
        }
        for name, payload in cases.items():
            with self.subTest(name), self.assertRaises(server.ValidationError):
                server.parse_payload(payload)
        for payload in (None, 1, "text", [1], [item(), "x"]):
            with self.subTest(payload=payload), self.assertRaises(server.ValidationError):
                server.parse_payload(payload)

    def test_limits_are_inclusive(self):
        update = server.parse_payload(item(hostId="h" * 64, title="t" * 80, detail="d" * 120, hostLabel="l" * 40,
                                           subAgentCount=999))[0]
        self.assertEqual(update.sub_agents, 999)
        self.assertEqual(len(server.parse_payload([item()] * 64)), 64)
        with self.assertRaisesRegex(server.ValidationError, "at most 64"):
            server.parse_payload([item()] * 65)
        with self.assertRaisesRegex(server.ValidationError, "Entry 2: subAgentCount"):
            server.parse_payload([item(), item(subAgentCount=False)])

    def test_status_aliases(self):
        expected = {
            "supernova": ["supernova", "done", "finished", "complete", "completed"],
            "working": ["working", "busy", "running", "thinking"],
            "waiting": ["waiting", "input", "needs_input", "needs-input", "blocked", "permission", "question"],
            "idle": ["idle", "ready", "online"],
            "offline": ["offline", "ended", "closed", "exit", "stopped", "gone"],
        }
        for status, aliases in expected.items():
            for alias in aliases:
                for variant in (alias, alias.upper(), f" {alias.title()} "):
                    with self.subTest(variant=variant):
                        self.assertEqual(server.parse_payload(item(status=variant))[0].status, status)

    def test_null_clears_text_and_keeps_count(self):
        update = server.parse_payload(item(title=None, detail="", hostLabel=None, subAgentCount=None))[0]
        self.assertEqual((update.title, update.detail, update.host_label), ("", "", ""))
        self.assertIsNone(update.sub_agents)

    def test_json_decoding(self):
        self.assertEqual(server.decode_json(b'\xef\xbb\xbf{"a": 1}'), {"a": 1})
        for raw in (b"", b"{", b"not json", b'{"a": NaN}', b'{"a": Infinity}', b"\xff\xfe\x00", b"[" * 100000):
            with self.subTest(raw=raw[:10]), self.assertRaises(server.ValidationError):
                server.decode_json(raw)


class UniverseTests(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "data" / "hosts.json"

    def make(self, **options):
        options.setdefault("data_file", self.path)
        return server.Universe(clock=self.clock, rng=random.Random(7), **options)

    def test_new_session_defaults_seed_and_events(self):
        universe = self.make()
        apply(universe, item(hostId="machine_ 1", sessionId="terminal_tab_4", subAgentCount=3, title="agent-universe"))
        state = universe.state(universe.take_events())
        self.assertEqual(state["type"], "state")
        self.assertEqual(state["rev"], 1)
        host, session = state["hosts"][0], state["sessions"][0]
        self.assertEqual((host["id"], host["label"], host["sessionCount"]), ("machine_ 1", "machine_ 1", 1))
        self.assertRegex(host["color"], r"^#[0-9a-f]{6}$")
        self.assertEqual(session["seed"], zlib.crc32(b"machine_ 1\x00terminal_tab_4"))
        self.assertEqual((session["status"], session["subAgentCount"], session["title"], session["detail"]),
                         ("working", 3, "agent-universe", None))
        self.assertEqual((session["createdAt"], session["updatedAt"], session["statusSince"]), (T0, T0, T0))
        self.assertEqual(session["stats"], {"tasksCompleted": 0, "peakSubAgents": 3, "subAgentsSpawned": 3,
                                            "workingMs": 0, "waitingMs": 0})
        self.assertEqual(kinds(state["events"]), ["host", "join"])
        self.assertEqual(universe.take_events(), [])

    def test_status_changes_accumulate_time_and_track_agents(self):
        universe = self.make()
        apply(universe, item(status="working", subAgentCount=2))
        universe.take_events()
        self.clock.advance(5000)
        apply(universe, item(status="waiting", subAgentCount=5, detail="Bash"))
        self.clock.advance(2000)
        apply(universe, item(status="working", subAgentCount=1))
        self.clock.advance(1000)
        apply(universe, item(status="working", subAgentCount=4))
        session = universe.state()["sessions"][0]
        self.assertEqual(session["stats"]["workingMs"], 5000)
        self.assertEqual(session["stats"]["waitingMs"], 2000)
        self.assertEqual(session["stats"]["peakSubAgents"], 5)
        self.assertEqual(session["stats"]["subAgentsSpawned"], 2 + 3 + 3)
        self.assertEqual(session["statusSince"], T0 + 7000)
        self.assertEqual(session["updatedAt"], T0 + 8000)
        self.assertEqual(session["detail"], "Bash")
        events = universe.take_events()
        self.assertEqual(kinds(events), ["status", "agents", "status", "agents", "agents"])
        self.assertEqual((events[0]["from"], events[0]["to"]), ("working", "waiting"))
        self.assertEqual((events[1]["from"], events[1]["to"]), (2, 5))

    def test_supernova_returns_to_idle_and_counts(self):
        universe = self.make()
        apply(universe, item(status="working", subAgentCount=5))
        universe.take_events()
        self.clock.advance(3000)
        apply(universe, item(status="DONE"))
        session = universe.state()["sessions"][0]
        self.assertEqual((session["status"], session["subAgentCount"], session["novaCount"]), ("idle", 0, 1))
        self.assertEqual((session["lastNovaAt"], session["statusSince"]), (T0 + 3000, T0 + 3000))
        self.assertEqual(session["stats"]["tasksCompleted"], 1)
        self.assertEqual(session["stats"]["workingMs"], 3000)
        events = universe.take_events()
        self.assertEqual(kinds(events), ["nova"])
        self.assertEqual(events[0]["novaCount"], 1)
        self.clock.advance(1000)
        apply(universe, item(status="supernova", subAgentCount=2))
        session = universe.state()["sessions"][0]
        self.assertEqual((session["subAgentCount"], session["novaCount"], session["status"]), (2, 2, "idle"))

    def test_supernova_for_new_session(self):
        universe = self.make()
        apply(universe, item(status="finished"))
        session = universe.state()["sessions"][0]
        self.assertEqual((session["status"], session["novaCount"], session["subAgentCount"]), ("idle", 1, 0))
        self.assertEqual(kinds(universe.take_events()), ["host", "join", "nova"])

    def test_offline_removes_and_unknown_offline_is_noop(self):
        universe = self.make()
        apply(universe, item(), item(sessionId="tab_2"))
        universe.take_events()
        self.assertEqual(apply(universe, item(status="exit")), 1)
        events = universe.take_events()
        self.assertEqual(kinds(events), ["leave"])
        self.assertEqual(events[0]["reason"], "offline")
        self.assertEqual([s["sessionId"] for s in universe.state()["sessions"]], ["tab_2"])
        self.assertEqual(universe.state()["hosts"][0]["sessionCount"], 1)
        rev = universe.rev
        self.assertEqual(apply(universe, item(sessionId="unknown", status="offline"),
                               item(hostId="nobody", status="gone")), 2)
        self.assertEqual(universe.rev, rev)
        self.assertEqual(universe.take_events(), [])
        self.assertEqual(len(universe.hosts), 1)

    def test_ttl_expiry(self):
        universe = self.make(session_ttl=60)
        apply(universe, item(sessionId="old"), item(sessionId="fresh"))
        universe.take_events()
        self.clock.advance(30_000)
        apply(universe, item(sessionId="fresh", status="idle"))
        universe.take_events()
        self.clock.advance(30_000)
        rev = universe.rev
        self.assertEqual(universe.sweep(), 1)
        events = universe.take_events()
        self.assertEqual([(e["kind"], e["sessionId"], e["reason"]) for e in events], [("leave", "old", "expired")])
        self.assertEqual(universe.rev, rev + 1)
        self.assertEqual(universe.sweep(), 0)
        self.assertEqual(len(universe.hosts), 1, "hosts survive session expiry")
        never = self.make(session_ttl=0, data_file=None)
        apply(never, item())
        self.clock.advance(10 ** 12)
        self.assertEqual(never.sweep(), 0)

    def test_host_colours_are_perceptually_distinct(self):
        # Worst case over 2000 seeds: 0.084 for 8 hosts, 0.056 for 12 (degree-based picking: 0.027, 0.019).
        for hosts, threshold in ((8, 0.075), (12, 0.05)):
            for seed in range(50):
                universe = server.Universe(clock=self.clock, rng=random.Random(seed))
                apply(universe, *[item(hostId=f"machine_{index}") for index in range(hosts)])
                hues = [host.hue for host in universe.hosts.values()]
                gap = min(server.color_distance(a, b) for i, a in enumerate(hues) for b in hues[i + 1:])
                with self.subTest(hosts=hosts, seed=seed):
                    self.assertGreaterEqual(gap, threshold)
                    self.assertTrue(all(0 <= hue < 360 for hue in hues))
        self.assertEqual(server.hue_to_hex(0), "#f04c4c")
        self.assertEqual(server.hue_to_hex(212.4), "#4c98f0")

    def test_colour_distance_is_perceptual(self):
        self.assertEqual(server.color_distance(42.0, 42.0), 0.0)
        self.assertAlmostEqual(server.color_distance(10, 200), server.color_distance(200, 10))
        self.assertAlmostEqual(server.color_distance(359.9, 0.1), server.color_distance(0.1, 359.9))
        # The same 40 degree step: green/lime looks much closer than blue/purple.
        self.assertLess(server.color_distance(120, 80), 0.7 * server.color_distance(230, 270))

    def test_stale_hosts_do_not_block_hues(self):
        universe = self.make(data_file=None)
        apply(universe, item(hostId="stale"), item(hostId="busy"))
        apply(universe, item(hostId="stale", status="offline"))
        self.clock.advance(server.HUE_MEMORY_MS - 1000)
        apply(universe, item(hostId="recent"), item(hostId="recent", status="offline"))
        self.clock.advance(2000)  # stale: idle and older than 7 days; busy: old but still has a session
        hues = {host.id: host.hue for host in universe.hosts.values()}
        self.assertEqual(sorted(universe.hue_references(self.clock.now)), sorted([hues["busy"], hues["recent"]]))
        with mock.patch.object(server, "pick_hue", wraps=server.pick_hue) as picker:
            apply(universe, item(hostId="new"))
        self.assertEqual(sorted(picker.call_args[0][0]), sorted([hues["busy"], hues["recent"]]))

    def test_ordering_by_host_first_seen_then_created(self):
        universe = self.make()
        apply(universe, item(hostId="b", sessionId="1"))
        self.clock.advance(10)
        apply(universe, item(hostId="a", sessionId="1"))
        self.clock.advance(10)
        apply(universe, item(hostId="b", sessionId="2"), item(hostId="a", sessionId="0"))
        state = universe.state()
        self.assertEqual([host["id"] for host in state["hosts"]], ["b", "a"])
        self.assertEqual([(s["hostId"], s["sessionId"]) for s in state["sessions"]],
                         [("b", "1"), ("b", "2"), ("a", "1"), ("a", "0")])

    def test_session_capacity_is_all_or_nothing(self):
        universe = self.make(max_sessions=2)
        apply(universe, item(sessionId="1"), item(sessionId="2"))
        rev = universe.rev
        with self.assertRaisesRegex(server.CapacityError, "Too many sessions"):
            apply(universe, item(sessionId="1", status="idle"), item(sessionId="3"))
        self.assertEqual(universe.rev, rev)
        self.assertEqual(universe.state()["sessions"][0]["status"], "working")
        apply(universe, item(sessionId="1", status="offline"), item(sessionId="3"))
        self.assertEqual(sorted(s.session_id for s in universe.sessions.values()), ["2", "3"])

    def test_host_capacity_evicts_least_recently_seen_idle_host(self):
        universe = self.make(max_hosts=2)
        apply(universe, item(hostId="a"))
        self.clock.advance(10)
        apply(universe, item(hostId="b"))
        with self.assertRaisesRegex(server.CapacityError, "Too many hosts"):
            apply(universe, item(hostId="c"))
        self.clock.advance(10)
        apply(universe, item(hostId="a", status="offline"))
        apply(universe, item(hostId="c"))
        self.assertEqual(sorted(universe.hosts), ["b", "c"])
        # A batch that frees a host and then needs its slot is planned exactly.
        apply(universe, item(hostId="b", status="offline"), item(hostId="d"), item(hostId="d", status="offline"),
              item(hostId="e"))
        self.assertEqual(sorted(universe.hosts), ["c", "e"])

    def test_hosts_persist_only_when_added_or_relabelled(self):
        universe = self.make()
        apply(universe, item(hostLabel="Machine 1"))
        self.assertEqual(universe.host_writes, 1)
        apply(universe, item(status="idle"), item(sessionId="tab_2", hostLabel="Machine 1"))
        self.assertEqual(universe.host_writes, 1)
        apply(universe, item(hostLabel="Workstation"), item(hostId="laptop"))
        self.assertEqual(universe.host_writes, 2, "one write per batch")
        saved = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual([(h["id"], h["label"]) for h in saved["hosts"]],
                         [("machine_1", "Workstation"), ("laptop", "laptop")])
        self.assertEqual([p.name for p in self.path.parent.iterdir()], ["hosts.json"])
        hues = {host.id: host.hue for host in universe.hosts.values()}
        restarted = self.make()
        self.assertEqual({host.id: host.hue for host in restarted.hosts.values()}, hues)
        self.assertEqual(restarted.hosts["machine_1"].label, "Workstation")
        self.assertEqual(restarted.sessions, {})
        apply(restarted, item(hostLabel=""))
        self.assertEqual(restarted.hosts["machine_1"].label, "machine_1")
        self.assertEqual(restarted.host_writes, 1)

    def test_corrupt_hosts_file_is_quarantined(self):
        self.path.parent.mkdir(parents=True)
        self.path.write_bytes(b'{"version":1,"hosts":[')
        with self.assertLogs("agent-universe", "WARNING") as logs:
            universe = self.make()
        self.assertIn("corrupt", logs.output[0])
        self.assertEqual(universe.hosts, {})
        names = [p.name for p in self.path.parent.iterdir()]
        self.assertEqual(len(names), 1)
        self.assertTrue(names[0].startswith("hosts.json.corrupt-"))
        apply(universe, item())
        self.assertTrue(self.path.exists())

    def test_invalid_host_records_are_skipped(self):
        self.path.parent.mkdir(parents=True)
        records = [{"id": "ok", "label": "OK", "hue": 10.0, "firstSeen": 1, "lastSeen": 2},
                   {"id": "", "hue": 20}, {"id": "badhue", "hue": "red"}, {"id": "ok", "hue": 30},
                   {"id": "nolabel", "hue": 359.99}]
        self.path.write_text(json.dumps({"version": 1, "hosts": records}), encoding="utf-8")
        with self.assertLogs("agent-universe", "WARNING"):
            universe = self.make()
        self.assertEqual(sorted(universe.hosts), ["nolabel", "ok"])
        self.assertEqual(universe.hosts["nolabel"].label, "nolabel")
        self.assertEqual(universe.hosts["nolabel"].hue, 0.0)


class PolicyTests(unittest.TestCase):
    def test_local_hostnames(self):
        local = ["localhost", "app.localhost", "127.0.0.1", "192.168.1.10", "10.0.0.5", "172.16.3.4", "100.64.0.1",
                 "169.254.1.1", "::1", "[::1]", "fe80::1", "fd12::1", "raspberrypi", "pi.local", "pi.lan",
                 "pi.home.arpa", "pi.internal", "PI.LOCAL."]
        public = ["8.8.8.8", "example.com", "evil.example", "2001:4860::1", "pi.local.evil.com", ""]
        for name in local:
            with self.subTest(name=name):
                self.assertTrue(server.is_local_hostname(name))
        for name in public:
            with self.subTest(name=name):
                self.assertFalse(server.is_local_hostname(name))

    def test_host_guard_and_origins(self):
        policy = server.AccessPolicy(["dash.example.com"], ["https://tools.example.org", "null"])
        self.assertTrue(policy.host_allowed("192.168.1.10:8090"))
        self.assertTrue(policy.host_allowed("[fd00::2]:8090"))
        self.assertTrue(policy.host_allowed("dash.example.com:8090"))
        self.assertTrue(policy.host_allowed(None))
        self.assertFalse(policy.host_allowed("evil.example"))
        self.assertFalse(policy.host_allowed("user@pi.local"))
        self.assertTrue(server.AccessPolicy(["*"]).host_allowed("evil.example"))
        self.assertTrue(policy.origin_allowed(None))
        self.assertTrue(policy.origin_allowed("http://192.168.1.20:5173"))
        self.assertTrue(policy.origin_allowed("https://tools.example.org/"))
        self.assertTrue(policy.origin_allowed("null"))
        self.assertTrue(policy.origin_allowed("http://dash.example.com:8090", "dash.example.com:8090"))
        self.assertFalse(policy.origin_allowed("http://other.example.com:8090", "dash.example.com:8090"))
        self.assertFalse(policy.origin_allowed("https://evil.example"))
        self.assertFalse(policy.origin_allowed("chrome-extension://abc"))
        self.assertFalse(server.AccessPolicy().origin_allowed("null"))
        self.assertTrue(server.AccessPolicy(allowed_origins=["*"]).origin_allowed("https://evil.example"))

    def test_rate_limiter(self):
        now = [0.0]
        limiter = server.RateLimiter(20, 3, clock=lambda: now[0])
        self.assertEqual([limiter.allow("a") for _ in range(4)], [True, True, True, False])
        self.assertTrue(limiter.allow("b"))
        now[0] += 0.1  # refills two tokens
        self.assertEqual([limiter.allow("a") for _ in range(3)], [True, True, False])


class ConfigTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.dir = Path(self.temp.name)

    def test_env_file_semantics(self):
        path = self.dir / ".env"
        path.write_text('﻿# Kommentar\nAU_PORT=18095\nAU_TOKEN="geheimer wert"\nAU_HOST=\'127.0.0.1\'\n'
                        "export AU_LOG_LEVEL=debug\nAU_MAX_CLIENTS=5\nKEINE ZUWEISUNG\n\n  AU_SESSION_TTL = 60  \n"
                        "AU_ALLOWED_ORIGINS=http://a.example, null\n", encoding="utf-8")
        environ = {"AU_MAX_CLIENTS": "7"}
        self.assertEqual(server.load_env_file(path, environ), [7])
        self.assertEqual(environ["AU_PORT"], "18095")
        self.assertEqual(environ["AU_TOKEN"], "geheimer wert")
        self.assertEqual(environ["AU_HOST"], "127.0.0.1")
        self.assertEqual(environ["AU_MAX_CLIENTS"], "7", "existing variables win")
        config = server.Config.from_env(environ)
        self.assertEqual((config.port, config.host, config.token, config.max_clients, config.session_ttl,
                          config.log_level), (18095, "127.0.0.1", "geheimer wert", 7, 60, "debug"))
        self.assertEqual(config.allowed_origins, ("http://a.example", "null"))
        self.assertEqual(server.load_env_file(self.dir / "missing.env", environ), [])
        with self.assertRaises(server.ConfigError):
            server.load_env_file(self.dir / "missing.env", environ, required=True)
        self.assertEqual(server.env_file_path({"AU_ENV_FILE": str(path)}), (path, True))
        self.assertEqual(server.env_file_path({}), (server.ROOT / ".env", False))

    def test_defaults_port_fallback_and_validation(self):
        config = server.Config.from_env({})
        self.assertEqual((config.host, config.port, config.session_ttl, config.max_clients, config.token),
                         ("0.0.0.0", 8090, 21600, 64, ""))
        self.assertEqual(config.data_file, server.ROOT / "data" / "hosts.json")
        self.assertEqual(config.web_dir, server.ROOT / "web")
        self.assertEqual(config.public_url, "")
        self.assertEqual(server.Config.from_env({"AU_PUBLIC_URL": "http://localhost:9000/"}).public_url,
                         "http://localhost:9000/")
        self.assertEqual(server.Config.from_env({"PORT": "9000"}).port, 9000)
        self.assertEqual(server.Config.from_env({"AU_PORT": "9001", "PORT": "9000"}).port, 9001)
        self.assertEqual(server.Config.from_env({"AU_SESSION_TTL": "0"}).session_ttl, 0)
        absolute = (self.dir / "hosts.json").resolve()
        self.assertEqual(server.Config.from_env({"AU_DATA_FILE": str(absolute)}).data_file, absolute)
        self.assertEqual(server.Config.from_env({"AU_WEB_DIR": "dist-web"}).web_dir, server.ROOT / "dist-web")
        for environ in ({"AU_PORT": "80"}, {"AU_PORT": "65536"}, {"AU_PORT": "abc"}, {"PORT": "-1"},
                        {"AU_SESSION_TTL": "-5"}, {"AU_MAX_CLIENTS": "0"}, {"AU_LOG_LEVEL": "verbose"}):
            with self.subTest(environ=environ), self.assertRaises(server.ConfigError):
                server.Config.from_env(environ)

    def test_port_in_use_message(self):
        message = server.bind_error_message("0.0.0.0", 8080, OSError(errno.EADDRINUSE, "in use"))
        self.assertIn("Port 8080 is already in use", message)
        self.assertIn("AU_PORT", message)
        with socket.socket() as blocker:
            blocker.bind(("127.0.0.1", 0))
            blocker.listen(1)
            port = blocker.getsockname()[1]
            app = server.AgentUniverseServer(server.Config(host="127.0.0.1", port=port, data_file=None,
                                                           web_dir=self.dir))
            with self.assertRaises(OSError) as caught:
                asyncio.run(app.start())
        self.assertIn(f"Port {port} is already in use", server.bind_error_message("127.0.0.1", port, caught.exception))


class OutboxTests(unittest.TestCase):
    """The per-client outbox keeps only the newest state frame and drops stalled clients."""

    class FakeTransport:
        def __init__(self):
            self.aborted = False

        def abort(self):
            self.aborted = True

    class FakeWriter:
        def __init__(self):
            self.frames = []
            self.release = asyncio.Event()
            self.transport = OutboxTests.FakeTransport()

        def write(self, data):
            self.frames.append(data)

        async def drain(self):
            await self.release.wait()

    def test_latest_state_wins_and_stall_aborts(self):
        async def scenario():
            writer = self.FakeWriter()
            client = server.WsClient(writer, "test", write_timeout=0.2)
            client.start()
            client.send_state(b"state-1")
            await asyncio.sleep(0.01)  # state-1 is now being written, drain blocks
            client.send_state(b"state-2")
            client.send_state(b"state-3")
            client.send_control(b"pong")
            writer.release.set()
            await asyncio.sleep(0.01)
            self.assertEqual(writer.frames, [b"state-1", b"state-3", b"pong"])
            writer.release.clear()
            client.send_state(b"state-4")
            await asyncio.sleep(0.4)
            self.assertTrue(writer.transport.aborted)
            await client.stop()
        asyncio.run(scenario())


# --------------------------------------------------------------------------------------- HTTP

class HttpTests(unittest.TestCase):
    def test_health(self):
        live = LiveServer(self)
        status, headers, body = live.request("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertEqual(headers["cache-control"], "no-store")
        self.assertEqual(headers["content-type"], "application/json; charset=utf-8")
        health = json.loads(body)
        self.assertEqual({k: health[k] for k in ("status", "version", "hosts", "sessions", "clients")},
                         {"status": "ok", "version": "1.0.0", "hosts": 0, "sessions": 0, "clients": 0})
        self.assertIsInstance(health["uptime"], int)
        status, headers, body = live.request("HEAD", "/api/health")
        self.assertEqual((status, body), (200, b""))
        self.assertGreater(int(headers["content-length"]), 0)

    def test_static_files(self):
        live = LiveServer(self)
        web = live.root / "web"
        status, headers, body = live.request("GET", "/")
        self.assertEqual((status, body), (200, (web / "index.html").read_bytes()))
        self.assertEqual(headers["content-type"], "text/html; charset=utf-8")
        self.assertIn("default-src 'self'; script-src 'self'", headers["content-security-policy"])
        self.assertNotIn("frame-ancestors", headers["content-security-policy"])
        self.assertEqual(headers["x-content-type-options"], "nosniff")
        self.assertEqual(headers["referrer-policy"], "no-referrer")
        self.assertEqual(headers["cache-control"], "no-cache")
        expected = {"/js/app.js": "text/javascript; charset=utf-8", "/css/style.css": "text/css; charset=utf-8",
                    "/favicon.svg": "image/svg+xml", "/dev/": "text/html; charset=utf-8"}
        for path, content_type in expected.items():
            with self.subTest(path=path):
                status, headers, _ = live.request("GET", path)
                self.assertEqual((status, headers["content-type"]), (200, content_type))
        self.assertNotIn("content-security-policy", live.request("GET", "/js/app.js")[1])

    def test_gzip_etag_and_head(self):
        live = LiveServer(self)
        original = (live.root / "web" / "css" / "style.css").read_bytes()
        status, headers, body = live.request("GET", "/css/style.css", headers={"Accept-Encoding": "gzip, br"})
        self.assertEqual((status, headers["content-encoding"]), (200, "gzip"))
        self.assertEqual(gzip.decompress(body), original)
        self.assertIn("Accept-Encoding", headers["vary"])
        status, plain_headers, plain = live.request("GET", "/css/style.css", headers={"Accept-Encoding": "identity"})
        self.assertEqual(plain, original)
        self.assertNotIn("content-encoding", plain_headers)
        self.assertNotEqual(plain_headers["etag"], headers["etag"])
        for etag in (plain_headers["etag"], headers["etag"], "W/" + plain_headers["etag"], '"x", ' + headers["etag"]):
            with self.subTest(etag=etag):
                status, not_modified, body = live.request("GET", "/css/style.css", headers={"If-None-Match": etag})
                self.assertEqual((status, body), (304, b""))
                self.assertEqual(not_modified["etag"], plain_headers["etag"])
        self.assertEqual(live.request("GET", "/css/style.css", headers={"If-None-Match": '"stale"'})[0], 200)
        status, head_headers, body = live.request("HEAD", "/css/style.css", headers={"Accept-Encoding": "gzip"})
        self.assertEqual((status, body), (200, b""))
        self.assertEqual(int(head_headers["content-length"]), int(headers["content-length"]))
        self.assertEqual(live.request("GET", "/css/style.css", headers={"Accept-Encoding": "gzip;q=0"})[1]
                         .get("content-encoding"), None)
        # A changed file is picked up (cache keyed by mtime and size).
        (live.root / "web" / "css" / "style.css").write_bytes(b"body{}")
        self.assertEqual(live.request("GET", "/css/style.css")[2], b"body{}")

    def test_blocked_paths(self):
        live = LiveServer(self)
        paths = ["/../outside.txt", "/%2e%2e/outside.txt", "/js/..%2f..%2foutside.txt", "/..%5coutside.txt",
                 "/js%5c..%5c..%5coutside.txt", "/..\\outside.txt", "/.secret.txt", "/%2esecret.txt",
                 "/js/.hidden.js", "/notes.md", "/js", "/js/", "/missing.js", "/index.html%00.js",
                 "/index.html::$DATA", "/index.html.", "/CON.js", "/js//app.js", "/%ff.js", "/web/index.html"]
        for path in paths:
            with self.subTest(path=path):
                status, headers, body = live.request("GET", path)
                self.assertEqual(status, 404)
                self.assertNotIn(b"secret", body)
                self.assertIn("error", json.loads(body))

    def test_symlink_escaping_root_is_blocked(self):
        live = LiveServer(self)
        try:
            os.symlink(live.root / "outside.txt", live.root / "web" / "link.txt")
            os.symlink(live.root / "web" / "js" / "app.js", live.root / "web" / "inside.js")
        except (OSError, NotImplementedError):
            self.skipTest("symlinks are not available")
        self.assertEqual(live.request("GET", "/link.txt")[0], 404)
        self.assertEqual(live.request("GET", "/inside.js")[0], 200)

    def test_missing_dashboard(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        with self.assertLogs("agent-universe", "WARNING"):
            live = LiveServer(self, root=Path(temp.name))
        status, _, body = live.request("GET", "/")
        self.assertEqual(status, 404)
        self.assertIn("index.html", json.loads(body)["error"])
        self.assertEqual(live.request("GET", "/api/health")[0], 200)

    def test_methods_and_unknown_routes(self):
        live = LiveServer(self)
        cases = [("DELETE", "/api/events", "POST, OPTIONS"), ("GET", "/api/events", "POST, OPTIONS"),
                 ("POST", "/api/state", "GET, HEAD, OPTIONS"), ("PUT", "/", "GET, HEAD, OPTIONS"),
                 ("PATCH", "/js/app.js", "GET, HEAD, OPTIONS"), ("POST", "/ws", "GET, OPTIONS")]
        for method, path, allow in cases:
            with self.subTest(method=method, path=path):
                status, headers, body = live.request(method, path)
                self.assertEqual((status, headers["allow"]), (405, allow))
                self.assertIn("not supported", json.loads(body)["error"])
        self.assertEqual(live.request("GET", "/api/unknown")[0], 404)
        status, headers, _ = live.request("OPTIONS", "*")
        self.assertEqual((status, headers["allow"]), (204, "GET, HEAD, POST, OPTIONS"))

    def test_post_and_state(self):
        live = LiveServer(self)
        status, headers, body = live.post({"hostId": "machine_ 1", "sessionId": "terminal_tab_4", "status": "busy",
                                           "subAgentCount": 3, "title": "agent-universe", "hostLabel": "Machine 1",
                                           "detail": "Bash", "extra": "ignored"},
                                          {"Content-Type": "text/plain"})
        self.assertEqual((status, body), (200, {"ok": True, "rev": 1, "accepted": 1}))
        self.assertEqual(headers["cache-control"], "no-store")
        status, headers, body = live.request("GET", "/api/state")
        state = json.loads(body)
        self.assertEqual((state["type"], state["rev"], state["events"]), ("state", 1, []))
        self.assertEqual(state["hosts"][0]["label"], "Machine 1")
        self.assertEqual(state["sessions"][0]["status"], "working")
        self.assertEqual(live.post([item(sessionId=str(n)) for n in range(5)])[2]["accepted"], 5)
        self.assertEqual(live.post([])[2], {"ok": True, "rev": 2, "accepted": 0})
        health = json.loads(live.request("GET", "/api/health")[2])
        self.assertEqual((health["hosts"], health["sessions"]), (2, 6))

    def test_post_validation_errors(self):
        live = LiveServer(self)
        for body in ('{"hostId": "a"', "", "[1, 2]", '{"hostId":"a","sessionId":"b","status":"x"}',
                     '{"hostId":"a","sessionId":"b","status":"idle","subAgentCount":true}',
                     json.dumps([item()] * 65)):
            with self.subTest(body=body[:40]):
                status, _, data = live.post(body)
                self.assertEqual(status, 400)
                self.assertIsInstance(data["error"], str)
        status, _, data = live.post([item(sessionId="ok"), item(sessionId="bad\u0007")])
        self.assertEqual(status, 400)
        self.assertIn("Entry 2", data["error"])
        self.assertEqual(json.loads(live.request("GET", "/api/state")[2])["sessions"], [], "batch is all-or-nothing")

    def test_body_size_and_framing_errors(self):
        live = LiveServer(self)
        response = live.raw(b"POST /api/events HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 70000\r\n\r\n")
        self.assertTrue(response.startswith(b"HTTP/1.1 413 "), response[:40])
        self.assertIn(b"Connection: close", response)
        response = live.raw(b"POST /api/events HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n"
                            b"0\r\n\r\n")
        self.assertTrue(response.startswith(b"HTTP/1.1 400 "), response[:40])
        self.assertIn("Transfer-Encoding".encode(), response.split(b"\r\n\r\n", 1)[1])
        response = live.raw(b"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Big: " + b"a" * 20000 + b"\r\n\r\n")
        self.assertTrue(response.startswith(b"HTTP/1.1 431 "), response[:40])
        for raw, code in ((b"GARBAGE\r\n\r\n", b"400"), (b"GET / HTTP/2.0\r\nHost: x\r\n\r\n", b"505"),
                          (b"GET / HTTP/1.1\r\n\r\n", b"400"), (b"GET / HTTP/1.1\r\nHost : x\r\n\r\n", b"400"),
                          (b"GET / HTTP/1.1\r\nHost: a\r\nHost: b\r\n\r\n", b"400"),
                          (b"GET relative HTTP/1.1\r\nHost: x\r\n\r\n", b"400")):
            with self.subTest(raw=raw):
                self.assertTrue(live.raw(raw).startswith(b"HTTP/1.1 " + code), raw)
        response = live.raw(b"GET /api/health HTTP/1.0\r\n\r\n")
        self.assertTrue(response.startswith(b"HTTP/1.1 200 "))

    def test_expect_continue(self):
        live = LiveServer(self)
        body = json.dumps(item()).encode()
        with socket.create_connection(("127.0.0.1", live.port), timeout=5) as sock:
            sock.sendall(b"POST /api/events HTTP/1.1\r\nHost: 127.0.0.1\r\nExpect: 100-continue\r\n"
                         b"Connection: close\r\nContent-Length: " + str(len(body)).encode() + b"\r\n\r\n")
            self.assertTrue(sock.recv(1024).startswith(b"HTTP/1.1 100 Continue"))
            sock.sendall(body)
            response = b""
            while True:
                chunk = sock.recv(4096)
                if not chunk:
                    break
                response += chunk
        self.assertTrue(response.startswith(b"HTTP/1.1 200 "))

    def test_keep_alive_reuses_connection(self):
        live = LiveServer(self)
        connection = http.client.HTTPConnection("127.0.0.1", live.port, timeout=5)
        self.addCleanup(connection.close)
        sockets = set()
        for path in ("/", "/js/app.js", "/css/style.css", "/api/health"):
            connection.request("GET", path)
            response = connection.getresponse()
            response.read()
            self.assertEqual(response.status, 200)
            self.assertEqual(response.getheader("Connection"), "keep-alive")
            sockets.add(id(connection.sock))
        self.assertEqual(len(sockets), 1)

    def test_token_auth(self):
        live = LiveServer(self, token="s3cret-Tökén")
        self.assertEqual(live.post(item())[0], 401)
        status, headers, body = live.post(item(), {"Authorization": "Bearer wrong"})
        self.assertEqual(status, 401)
        self.assertIn("Bearer", headers["www-authenticate"])
        self.assertIn("Token", body["error"])
        token = "s3cret-Tökén".encode("utf-8").decode("latin-1")  # http.client sends Latin-1
        self.assertEqual(live.post(item(), {"Authorization": "Bearer " + token})[0], 200)
        self.assertEqual(live.post(item(), {"authorization": "bearer " + token})[0], 200)
        self.assertEqual(live.post(item(), {"X-Agent-Universe-Token": token})[0], 200)
        self.assertEqual(live.request("GET", "/api/state")[0], 200, "GET stays open")

    def test_host_header_guard(self):
        live = LiveServer(self)
        for host in ("evil.example", "8.8.8.8:8090", "pi.example.com"):
            with self.subTest(host=host):
                status, _, body = live.request("GET", "/api/state", headers={"Host": host})
                self.assertEqual(status, 403)
                self.assertIn("AU_ALLOWED_HOSTS", json.loads(body)["error"])
        for host in ("192.168.1.10:8090", "raspberrypi:8090", "pi.local", "[::1]:8090", "localhost"):
            with self.subTest(host=host):
                self.assertEqual(live.request("GET", "/api/state", headers={"Host": host})[0], 200)
        allowed = LiveServer(self, allowed_hosts=("pi.example.com",))
        self.assertEqual(allowed.request("GET", "/", headers={"Host": "pi.example.com:8090"})[0], 200)

    def test_cors(self):
        live = LiveServer(self)
        preflight = {"Origin": "http://192.168.1.20:5173", "Access-Control-Request-Method": "POST",
                     "Access-Control-Request-Headers": "content-type", "Access-Control-Request-Private-Network": "true"}
        status, headers, body = live.request("OPTIONS", "/api/events", headers=preflight)
        self.assertEqual((status, body), (204, b""))
        self.assertEqual(headers["access-control-allow-origin"], "http://192.168.1.20:5173")
        self.assertEqual(headers["vary"], "Origin")
        self.assertEqual(headers["access-control-allow-methods"], "GET, HEAD, POST, OPTIONS")
        self.assertEqual(headers["access-control-allow-headers"],
                         "Content-Type, Authorization, X-Agent-Universe-Token")
        self.assertEqual(headers["access-control-max-age"], "600")
        self.assertEqual(headers["access-control-allow-private-network"], "true")
        del preflight["Access-Control-Request-Private-Network"]
        self.assertNotIn("access-control-allow-private-network", live.request("OPTIONS", "/api/events",
                                                                              headers=preflight)[1])
        foreign = {"Origin": "https://evil.example"}
        self.assertEqual(live.request("OPTIONS", "/api/events", headers=foreign)[0], 403)
        status, _, body = live.post(item(), foreign)
        self.assertEqual(status, 403)
        self.assertIn("AU_ALLOWED_ORIGINS", body["error"])
        self.assertEqual(json.loads(live.request("GET", "/api/state")[2])["sessions"], [])
        status, headers, _ = live.request("GET", "/api/state", headers=foreign)
        self.assertEqual(status, 200)
        self.assertNotIn("access-control-allow-origin", headers)
        status, headers, _ = live.post(item(), {"Origin": "http://raspberrypi.local:8090"})
        self.assertEqual((status, headers["access-control-allow-origin"]), (200, "http://raspberrypi.local:8090"))
        status, headers, _ = live.request("GET", "/css/style.css", headers={"Origin": "http://localhost:3000"})
        self.assertEqual(headers["vary"], "Accept-Encoding, Origin")
        configured = LiveServer(self, allowed_origins=("https://evil.example",))
        self.assertEqual(configured.post(item(), foreign)[0], 200)

    def test_rate_limit(self):
        live = LiveServer(self, rate=1.0, burst=3)
        statuses = [live.post(item())[0] for _ in range(3)]
        status, headers, body = live.post(item())
        self.assertEqual(statuses, [200, 200, 200])
        self.assertEqual((status, headers["retry-after"]), (429, "1"))
        self.assertIn("Too many requests", body["error"])
        self.assertEqual(live.request("GET", "/api/health")[0], 200, "GET is not rate limited")

    def test_capacity_limits(self):
        live = LiveServer(self, max_sessions=2, max_hosts=2)
        self.assertEqual(live.post([item(sessionId="1"), item(sessionId="2")])[0], 200)
        status, _, body = live.post(item(sessionId="3"))
        self.assertEqual(status, 429)
        self.assertIn("Too many sessions", body["error"])
        live.post([item(sessionId="1", status="offline"), item(sessionId="2", status="offline")])
        self.assertEqual(live.post([item(hostId="a"), item(hostId="b")])[0], 200)
        status, _, body = live.post(item(hostId="c"))
        self.assertEqual(status, 429)
        self.assertIn("Too many hosts", body["error"])

    def test_hosts_survive_restart(self):
        first = LiveServer(self)
        first.post(item(hostLabel="Machine 1"))
        first.post(item(hostId="laptop", sessionId="x"))
        hosts = json.loads(first.request("GET", "/api/state")[2])["hosts"]
        first.close()
        second = LiveServer(self, root=first.root)
        state = json.loads(second.request("GET", "/api/state")[2])
        self.assertEqual([(h["id"], h["label"], h["hue"], h["sessionCount"]) for h in state["hosts"]],
                         [(h["id"], h["label"], h["hue"], 0) for h in hosts])
        self.assertEqual(state["sessions"], [])
        second.post(item(hostLabel="Workstation"))
        second.close()
        third = LiveServer(self, root=first.root)
        self.assertEqual(json.loads(third.request("GET", "/api/state")[2])["hosts"][0]["label"], "Workstation")


# --------------------------------------------------------------------------------------- WebSocket

class WebSocketTests(unittest.TestCase):
    def connect(self, live, **options):
        client = WsTestClient(live.port, **options)
        self.addCleanup(client.close)
        return client

    def wait_for_clients(self, live, count):
        deadline = time.monotonic() + 3
        while live.call(lambda: len(live.app.clients)) != count:
            if time.monotonic() > deadline:
                self.fail(f"expected {count} clients")
            time.sleep(0.01)

    def test_accept_value(self):
        self.assertEqual(server.websocket_accept("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")

    def test_snapshot_and_broadcast(self):
        live = LiveServer(self)
        live.post(item(sessionId="before"))
        time.sleep(0.2)  # let the coalesced broadcast for this change pass before connecting
        client = self.connect(live, origin=f"http://127.0.0.1:{live.port}")
        self.assertEqual(client.status, 101)
        expected = base64.b64encode(hashlib.sha1((client.key + server.WS_GUID).encode()).digest()).decode()
        self.assertEqual(client.headers["sec-websocket-accept"], expected)
        self.assertEqual(client.headers["upgrade"].lower(), "websocket")
        snapshot = client.recv_json()
        self.assertEqual((snapshot["type"], snapshot["rev"], snapshot["events"]), ("state", 1, []))
        self.assertEqual([s["sessionId"] for s in snapshot["sessions"]], ["before"])
        self.assertIsInstance(snapshot["serverTime"], int)
        live.post([item(hostId="m2", sessionId="a", subAgentCount=2), item(sessionId="before", status="waiting")])
        message = client.recv_json()
        self.assertEqual(message["rev"], 2)
        self.assertEqual(kinds(message["events"]), ["host", "join", "status"])
        self.assertEqual(len(message["sessions"]), 2)
        live.post(item(hostId="m2", sessionId="a", status="done"))
        live.post(item(sessionId="before", status="offline"))
        events = []
        while len(events) < 2:
            events += client.recv_json()["events"]
        self.assertEqual([(e["kind"], e["sessionId"]) for e in events], [("nova", "a"), ("leave", "before")])
        self.assertEqual(json.loads(live.request("GET", "/api/health")[2])["clients"], 1)

    def test_ping_pong_and_fragmentation(self):
        live = LiveServer(self)
        client = self.connect(live)
        client.recv_json()
        client.send_json({"type": "hello"})
        client.send_frame(0x2, b"\x00\x01")
        client.send_json({"type": "ping"})
        pong = client.recv_json()
        self.assertEqual(pong["type"], "pong")
        self.assertIsInstance(pong["serverTime"], int)
        client.send_frame(0x9, b"abc")
        self.assertEqual(client.recv_frame(), (True, 0xA, b"abc"))
        client.send_frame(0x1, b'{"type":', fin=False)
        client.send_frame(0x9, b"mid")
        client.send_frame(0x0, b' "pi', fin=False)
        client.send_frame(0x0, b'ng"}', fin=True)
        self.assertEqual(client.recv_frame(), (True, 0xA, b"mid"))
        self.assertEqual(client.recv_json()["type"], "pong")

    def test_close_handshake(self):
        live = LiveServer(self)
        client = self.connect(live)
        client.recv_json()
        self.wait_for_clients(live, 1)
        client.send_frame(0x8, struct.pack("!H", 1000) + "bye ✓".encode())
        client.expect_close(1000)
        self.assertTrue(client.expect_eof())
        self.wait_for_clients(live, 0)

    def test_protocol_errors_close_the_connection(self):
        live = LiveServer(self)
        cases = [
            (lambda c: c.send_frame(0x1, b'{"type":"ping"}', mask=False), 1002),
            (lambda c: c.send_frame(0x1, b"", length=70000), 1009),
            (lambda c: c.send_frame(0x1, b"\xff\xfe"), 1007),
            (lambda c: c.send_frame(0x0, b"x"), 1002),
            (lambda c: c.send_frame(0x9, b"x", fin=False), 1002),
            (lambda c: c.send_frame(0x3, b"x"), 1002),
            (lambda c: c.send_frame(0x8, struct.pack("!H", 1005)), 1002),
        ]
        for send, code in cases:
            with self.subTest(code=code):
                client = self.connect(live)
                client.recv_json()
                send(client)
                client.expect_close(code)
                self.assertTrue(client.expect_eof())
        oversized = self.connect(live)
        oversized.recv_json()
        oversized.send_frame(0x1, b"a" * 40000, fin=False)
        oversized.send_frame(0x0, b"a" * 30000, fin=True)
        oversized.expect_close(1009)

    def test_handshake_rejections(self):
        live = LiveServer(self, max_clients=1)
        foreign = WsTestClient(live.port, origin="https://evil.example")
        self.addCleanup(foreign.close)
        self.assertEqual(foreign.status, 403)
        self.assertIn("AU_ALLOWED_ORIGINS", json.loads(foreign.body)["error"])
        bad_version = WsTestClient(live.port, headers={"Sec-WebSocket-Version": "8"})
        self.addCleanup(bad_version.close)
        self.assertEqual(bad_version.status, 426)  # versions "13, 8" combined: not exactly 13
        bad_key = WsTestClient(live.port, key="short")
        self.addCleanup(bad_key.close)
        self.assertEqual(bad_key.status, 400)
        status, headers, _ = live.request("GET", "/ws")
        self.assertEqual((status, headers["upgrade"]), (426, "websocket"))
        status, headers, _ = live.request("GET", "/ws", headers={"Upgrade": "websocket", "Connection": "Upgrade",
                                                                 "Sec-WebSocket-Version": "8",
                                                                 "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ=="})
        self.assertEqual((status, headers["sec-websocket-version"]), (426, "13"))
        first = self.connect(live, origin="http://192.168.1.20:8090")
        self.assertEqual(first.status, 101)
        first.recv_json()
        second = WsTestClient(live.port)
        self.addCleanup(second.close)
        self.assertEqual(second.status, 503)
        self.assertIn("at most 1", json.loads(second.body)["error"])
        first.send_frame(0x8, struct.pack("!H", 1000))
        first.expect_close(1000)
        self.wait_for_clients(live, 0)
        third = self.connect(live)
        self.assertEqual(third.status, 101)

    def test_heartbeat(self):
        live = LiveServer(self, heartbeat_interval=0.1)
        client = self.connect(live)
        client.recv_json()
        seen = set()
        for _ in range(10):
            _, opcode, payload = client.recv_frame()
            if opcode == 0x1:
                message = json.loads(payload)
                self.assertEqual(message["type"], "heartbeat")
                self.assertEqual(message["rev"], 0)
                self.assertIsInstance(message["serverTime"], int)
            seen.add(opcode)
            if seen >= {0x1, 0x9}:
                break
        self.assertEqual(seen, {0x1, 0x9})

    def test_silent_client_is_dropped(self):
        live = LiveServer(self, idle_timeout=0.3)
        client = self.connect(live)
        client.recv_json()
        started = time.monotonic()
        client.expect_close(1001)
        self.assertTrue(client.expect_eof())
        self.assertLess(time.monotonic() - started, 3)
        self.wait_for_clients(live, 0)

    def test_session_expiry_is_broadcast(self):
        live = LiveServer(self, session_ttl=0.3, sweep_interval=0.05)
        client = self.connect(live)
        client.recv_json()
        live.post(item())
        message = client.recv_until(lambda m: any(e["kind"] == "leave" for e in m["events"]))
        leave = [e for e in message["events"] if e["kind"] == "leave"][0]
        self.assertEqual(leave["reason"], "expired")
        self.assertEqual(message["sessions"], [])
        self.assertEqual(len(message["hosts"]), 1)

    def test_shutdown_closes_with_going_away(self):
        live = LiveServer(self)
        client = self.connect(live)
        client.recv_json()
        self.wait_for_clients(live, 1)
        stopping = asyncio.run_coroutine_threadsafe(live.app.stop(), live.loop)
        payload = client.expect_close(1001)
        self.assertIn("shutting down", payload[2:].decode("utf-8"))
        client.send_frame(0x8, struct.pack("!H", 1001))
        self.assertTrue(client.expect_eof())
        stopping.result(5)


if __name__ == "__main__":
    unittest.main()
