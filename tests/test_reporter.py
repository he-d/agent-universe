"""Tests for reporter/universe_reporter.py and tools/simulate.py (stdlib unittest only).

Run from the project root:  python -m unittest discover -s tests -v

Everything runs against a fake HTTP server on an ephemeral port and in temporary
directories; the real ~/.claude/settings.json and ~/.agent-universe are never touched.
If server.py exists, an end-to-end test also runs against the real broker.
"""

import atexit
import json
import os
import random
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPORTER = os.path.join(ROOT, "reporter", "universe_reporter.py")
SIMULATOR = os.path.join(ROOT, "tools", "simulate.py")
SERVER = os.path.join(ROOT, "server.py")
sys.path.insert(0, os.path.join(ROOT, "reporter"))

import universe_reporter as ur  # noqa: E402

VALID_STATUSES = {"idle", "working", "waiting", "supernova", "offline"}

# Hook subprocesses import the reporter as a module (cached bytecode), exactly like the launcher
# that `install` writes, instead of recompiling the 1800-line script for every run.
LAUNCHER_DIR = tempfile.mkdtemp(prefix="au-launcher-")
HOOK_LAUNCHER = os.path.join(LAUNCHER_DIR, "universe_reporter_hook.py")
with open(HOOK_LAUNCHER, "w", encoding="utf-8") as _handle:
    _handle.write(ur.LAUNCHER_SOURCE.replace(
        "os.path.dirname(os.path.abspath(__file__))", repr(os.path.join(ROOT, "reporter"))))


def tearDownModule():
    shutil.rmtree(LAUNCHER_DIR, ignore_errors=True)


atexit.register(tearDownModule)  # also when the module is imported outside unittest


# ----------------------------------------------------------------------------------------------
# Fake broker
# ----------------------------------------------------------------------------------------------
class FakeServer(object):
    """Records POST /api/events payloads in processing order; answers like the real broker."""

    def __init__(self, jitter=0.0):
        self.lock = threading.Lock()
        self.events = []  # flattened payloads in processing order
        self.requests = []  # (method, path, headers, raw body)
        self.fail_status = None
        self.jitter = jitter
        self.rev = 0
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def reply(self, status, obj):
                data = json.dumps(obj).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                with owner.lock:
                    owner.requests.append(("GET", self.path, dict(self.headers), b""))
                self.reply(200, {"status": "ok", "version": "1.0.0", "uptime": 42, "hosts": 1,
                                 "sessions": 1, "clients": 0})

            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                if owner.jitter:
                    time.sleep(random.uniform(0, owner.jitter))
                with owner.lock:
                    owner.requests.append(("POST", self.path, dict(self.headers), body))
                    if owner.fail_status:
                        status = owner.fail_status
                    else:
                        items = json.loads(body)
                        items = items if isinstance(items, list) else [items]
                        owner.events.extend(items)
                        owner.rev += 1
                        status = 200
                    rev = owner.rev
                if status != 200:
                    self.reply(status, {"error": "test error"})
                else:
                    self.reply(200, {"ok": True, "rev": rev, "accepted": len(items)})

        class Server(ThreadingHTTPServer):
            request_queue_size = 128  # default 5 would refuse bursts of parallel hook processes
            daemon_threads = True

        self.httpd = Server(("127.0.0.1", 0), Handler)
        self.url = "http://127.0.0.1:%d" % self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02},
                                       daemon=True)
        self.thread.start()

    def for_session(self, sid):
        with self.lock:
            return [e for e in self.events if e.get("sessionId") == sid]

    def clear(self):
        with self.lock:
            del self.events[:]
            del self.requests[:]

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def clean_env(**extra):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("AU_", "CLAUDE_"))}
    env.update({k: v for k, v in extra.items() if v is not None})
    return env


def ev(name, sid="s1", **fields):
    data = {"session_id": sid, "hook_event_name": name, "transcript_path": "/tmp/t.jsonl",
            "cwd": os.path.join(os.sep, "work", "demo-project"), "permission_mode": "default"}
    data.update(fields)
    return data


class ReporterCase(unittest.TestCase):
    jitter = 0.0

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="au-reporter-test-")
        self.home = os.path.join(self.tmp, "home")
        self.server = FakeServer(self.jitter)
        self.env = clean_env(AU_REPORTER_HOME=self.home, AU_SERVER=self.server.url, AU_HOST_ID="testhost",
                             AU_HOST_LABEL="Test Host")

    def tearDown(self):
        self.server.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def hook(self, event, now=None, env=None):
        """In-process hook run (fast); returns the summary dict."""
        raw = event if isinstance(event, bytes) else json.dumps(event).encode()
        return ur.run_hook(raw, env or self.env, now=now)

    def hook_process(self, event, env=None, script=HOOK_LAUNCHER):
        raw = event if isinstance(event, bytes) else json.dumps(event).encode()
        proc = subprocess.run([sys.executable, "-I", "-S", script, "hook"], input=raw,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env or self.env, timeout=30)
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(proc.stdout, b"", "hook must never write to stdout")
        return proc

    def session_dir(self, sid="s1"):
        return ur.session_dir(self.home, sid)

    def last(self, sid="s1"):
        events = self.server.for_session(sid)
        return events[-1] if events else None


# ----------------------------------------------------------------------------------------------
# Mapping table
# ----------------------------------------------------------------------------------------------
class MappingTests(ReporterCase):
    def expect(self, event, status, agents=None, detail=None, now=None):
        info = self.hook(event, now=now)
        payload = info.get("payload")
        self.assertIsNotNone(payload, info)
        self.assertEqual(payload["status"], status, (event["hook_event_name"], info))
        if agents is not None:
            self.assertEqual(payload["subAgentCount"], agents, info)
        if detail is not None:
            self.assertEqual(payload["detail"], detail, info)
        return payload

    def test_full_cycle(self):
        p = self.expect(ev("SessionStart", source="startup"), "idle", 0, "")
        self.assertEqual(p["title"], "demo-project")
        self.assertEqual((p["hostId"], p["hostLabel"], p["sessionId"]), ("testhost", "Test Host", "s1"))
        self.expect(ev("UserPromptSubmit", prompt="geheimer Prompt"), "working", 0, "")
        self.expect(ev("PreToolUse", tool_name="Bash", tool_use_id="t1",
                       tool_input={"command": "cat /etc/secret.txt"}), "working", detail="Bash")
        self.expect(ev("PermissionRequest", tool_name="Bash", tool_input={"command": "cat /etc/secret.txt"}),
                    "waiting", detail="Bash")
        self.expect(ev("PostToolUse", tool_name="Bash", tool_use_id="t1", tool_response="x"), "working")
        self.expect(ev("PreToolUse", tool_name="AskUserQuestion", tool_use_id="q1"), "waiting",
                    detail="AskUserQuestion")
        self.expect(ev("PostToolUse", tool_name="AskUserQuestion", tool_use_id="q1"), "working")
        self.expect(ev("PreToolUse", tool_name="ExitPlanMode", tool_use_id="q2"), "waiting")
        self.expect(ev("PermissionRequest", tool_name="ExitPlanMode"), "waiting")
        self.expect(ev("PostToolUse", tool_name="ExitPlanMode", tool_use_id="q2"), "working")
        self.expect(ev("Notification", notification_type="permission_prompt", message="x"), "waiting")
        self.expect(ev("PostToolUseFailure", tool_name="Bash", tool_use_id="t9", error="boom"), "working")
        self.expect(ev("Notification", notification_type="elicitation_dialog", message="x"), "waiting")
        self.expect(ev("UserPromptSubmit", prompt="weiter"), "working")
        # sub-agents: Agent tool call + SubagentStart must not be counted twice
        self.expect(ev("PreToolUse", tool_name="Agent", tool_use_id="a1",
                       tool_input={"subagent_type": "Explore", "prompt": "private"}), "working", 1, "Agent: Explore")
        self.expect(ev("SubagentStart", agent_id="ag1", agent_type="Explore"), "working", 1)
        self.expect(ev("SubagentStart", agent_id="ag2", agent_type="Plan"), "working", 2)
        self.expect(ev("SubagentStart", agent_id="ag2", agent_type="Plan"), "working", 2)  # repeat: idempotent
        self.expect(ev("PreToolUse", agent_id="ag1", agent_type="Explore", tool_name="Grep", tool_use_id="g1"),
                    "working", 2, "Grep")
        self.expect(ev("SubagentStop", agent_id="ag1", agent_type="Explore"), "working", 1)
        self.expect(ev("PostToolUse", tool_name="Agent", tool_use_id="a1"), "working", 1)
        self.expect(ev("Stop", stop_hook_active=False, background_tasks=[{"id": "x", "type": "subagent"}]),
                    "supernova", 1, "")
        self.expect(ev("Notification", notification_type="idle_prompt", message="x"), "idle", 1)
        info = self.hook(ev("SessionEnd", reason="prompt_input_exit"))
        self.assertEqual(info["payload"], {"hostId": "testhost", "sessionId": "s1", "status": "offline"})
        self.assertEqual(self.last()["status"], "offline")
        self.assertFalse(os.path.exists(self.session_dir()))
        # privacy: no command, prompt, path or file content ever leaves the machine
        bodies = b" ".join(r[3] for r in self.server.requests)
        for secret in (b"secret", b"private", b"/work", b"\\work", b"/etc", b"cat "):
            self.assertNotIn(secret, bodies)
        for event in self.server.events:
            self.assertIn(event["status"], VALID_STATUSES)

    def test_fallback_without_subagent_events(self):
        """Old Claude Code without SubagentStart: the Agent tool call itself counts (by tool_use_id)."""
        self.hook(ev("UserPromptSubmit"))
        self.expect(ev("PreToolUse", tool_name="Task", tool_use_id="a1", tool_input={"subagent_type": "x"}),
                    "working", 1, "Task: x")
        self.expect(ev("PreToolUse", tool_name="Task", tool_use_id="a2"), "working", 2)
        self.expect(ev("PostToolUseFailure", tool_name="Task", tool_use_id="a1", error="e"), "working", 1)
        self.expect(ev("PostToolUse", tool_name="Task", tool_use_id="a2"), "working", 0)

    def test_stop_reconciles_lost_subagents(self):
        self.hook(ev("UserPromptSubmit"))
        self.hook(ev("SubagentStart", agent_id="lost1"))
        self.hook(ev("SubagentStart", agent_id="lost2"))
        self.expect(ev("Stop", background_tasks=[]), "supernova", 0)
        self.hook(ev("SubagentStart", agent_id="keep"))
        self.expect(ev("Stop"), "idle", 1)  # no background_tasks field: keep markers; already idle: no nova

    def test_single_supernova_per_turn(self):
        self.hook(ev("UserPromptSubmit"))
        self.hook(ev("Stop"))
        self.hook(ev("Stop", stop_hook_active=True))
        statuses = [e["status"] for e in self.server.for_session("s1")]
        self.assertEqual(statuses.count("supernova"), 1, statuses)

    def test_stop_failure_is_idle_without_nova(self):
        self.hook(ev("UserPromptSubmit"))
        self.expect(ev("StopFailure", error="rate_limit"), "idle")
        self.assertNotIn("supernova", [e["status"] for e in self.server.events])

    def test_subagent_events_do_not_wake_an_idle_session(self):
        self.hook(ev("UserPromptSubmit"))
        self.hook(ev("SubagentStart", agent_id="bg"))
        self.expect(ev("Stop", background_tasks=[{"type": "subagent"}]), "supernova", 1)
        self.expect(ev("PreToolUse", agent_id="bg", tool_name="Read", tool_use_id="r"), "idle", 1, "")
        self.expect(ev("PermissionRequest", agent_id="bg", tool_name="WebFetch"), "waiting", 1)
        self.expect(ev("PostToolUse", agent_id="bg", tool_name="WebFetch", tool_use_id="w"), "idle", 1)
        self.expect(ev("SubagentStop", agent_id="bg"), "idle", 0)

    def test_permission_of_one_agent_survives_tools_of_others(self):
        self.hook(ev("UserPromptSubmit"))
        self.hook(ev("SubagentStart", agent_id="x"))
        self.expect(ev("PermissionRequest", agent_id="x", tool_name="Bash"), "waiting")
        self.expect(ev("PreToolUse", tool_name="Read", tool_use_id="r1"), "waiting", detail="Read")
        self.expect(ev("PostToolUse", agent_id="y", tool_name="Edit", tool_use_id="e1"), "waiting")
        self.expect(ev("PostToolUse", agent_id="x", tool_name="Bash", tool_use_id="b1"), "working")

    def test_rejected_permission_is_resolved_by_next_tool_call(self):
        t0 = time.time()
        self.hook(ev("UserPromptSubmit"), now=t0)
        self.expect(ev("PermissionRequest", tool_name="Bash"), "waiting", now=t0 + 0.1)
        # parallel call of the same batch (< 2 s later) must not clear the prompt
        self.expect(ev("PreToolUse", tool_name="Glob", tool_use_id="g"), "waiting", now=t0 + 0.2)
        # user rejected (no PostToolUse); Claude continues with another tool later
        self.expect(ev("PreToolUse", tool_name="Edit", tool_use_id="e"), "working", now=t0 + 5)

    def test_idle_prompt_waiting_is_configurable(self):
        self.hook(ev("UserPromptSubmit"))
        self.hook(ev("Stop"))
        env = dict(self.env, AU_IDLE_PROMPT_WAITING="1")
        info = self.hook(ev("Notification", notification_type="idle_prompt"), env=env)
        self.assertEqual(info["payload"]["status"], "waiting")
        info = self.hook(ev("UserPromptSubmit"), env=env)
        self.assertEqual(info["payload"]["status"], "working")
        self.assertEqual(self.hook(ev("Notification", notification_type="auth_success")).get("payload"), None)

    def test_compact_keeps_status_and_reset_sources_clear(self):
        self.hook(ev("UserPromptSubmit"))
        self.hook(ev("SubagentStart", agent_id="a"))
        self.expect(ev("SessionStart", source="compact"), "working", 1)
        self.expect(ev("SessionStart", source="resume"), "idle", 0)

    def test_elicitation(self):
        self.hook(ev("UserPromptSubmit"))
        self.expect(ev("Elicitation", mcp_server_name="tracker", message="?", mode="form"), "waiting")
        self.expect(ev("ElicitationResult", mcp_server_name="tracker", action="accept"), "working")
        self.expect(ev("Elicitation", mcp_server_name="tracker"), "waiting")
        self.expect(ev("PostToolUse", tool_name="mcp__tracker__create", tool_use_id="m"), "working")

    def test_project_dir_wins_over_cwd_and_ids_are_cleaned(self):
        env = dict(self.env, CLAUDE_PROJECT_DIR=os.path.join(os.sep, "repos", "Mein Projekt"))
        info = self.hook(ev("SessionStart", sid="s\x07x", source="startup", cwd="/repos/Mein Projekt/src"), env=env)
        self.assertEqual(info["payload"]["title"], "Mein Projekt")
        self.assertEqual(info["payload"]["sessionId"], "sx")

    def test_unknown_or_irrelevant_input_sends_nothing(self):
        for event in (ev("PreCompact", trigger="auto"), {"hook_event_name": "Stop"}, {"session_id": "x"},
                      ev("Stop", sid=""), ev("Stop", sid=5)):
            self.hook(event)
        self.assertEqual(self.server.requests, [])


class DedupeTests(ReporterCase):
    def test_unchanged_state_is_not_resent(self):
        now = time.time()
        self.hook(ev("UserPromptSubmit"), now=now)
        for i in range(5):
            self.hook(ev("PreToolUse", tool_name="Read", tool_use_id="r%d" % i), now=now + i * 0.01)
            self.hook(ev("PostToolUse", tool_name="Read", tool_use_id="r%d" % i), now=now + i * 0.01)
        self.assertEqual([e["detail"] for e in self.server.for_session("s1")], ["", "Read"])
        info = self.hook(ev("PreToolUse", tool_name="Read", tool_use_id="late"), now=now + ur.REFRESH_SECONDS + 1)
        self.assertEqual(info["post"], "ok")  # periodic refresh
        self.assertEqual(len(self.server.for_session("s1")), 3)

    def test_detail_change_is_sent(self):
        self.hook(ev("UserPromptSubmit"))
        self.hook(ev("PreToolUse", tool_name="Read", tool_use_id="1"))
        self.hook(ev("PreToolUse", tool_name="Edit", tool_use_id="2"))
        self.assertEqual([e["detail"] for e in self.server.for_session("s1")], ["", "Read", "Edit"])


# ----------------------------------------------------------------------------------------------
# Concurrency: parallel hook processes (parallel sub-agents)
# ----------------------------------------------------------------------------------------------
class ConcurrencyTests(ReporterCase):
    jitter = 0.03  # reorder concurrent requests at the server

    def run_parallel(self, events):
        procs = [subprocess.Popen([sys.executable, "-I", "-S", HOOK_LAUNCHER, "hook"], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=self.env)
                 for _ in events]
        for proc, event in zip(procs, events):  # write all inputs first so they run concurrently
            proc.stdin.write(json.dumps(event).encode())
            proc.stdin.close()
        for proc in procs:
            out = proc.stdout.read()
            proc.wait(timeout=30)
            proc.stdout.close()
            proc.stderr.close()
            self.assertEqual(proc.returncode, 0)
            self.assertEqual(out, b"")

    def test_parallel_subagent_start_and_stop(self):
        self.hook(ev("UserPromptSubmit"))
        self.run_parallel([ev("SubagentStart", agent_id="agent-%02d" % i, agent_type="Explore") for i in range(12)])
        agents_dir = os.path.join(self.session_dir(), "agents")
        self.assertEqual(len(os.listdir(agents_dir)), 12)
        self.assertEqual(self.last()["subAgentCount"], 12)
        self.run_parallel([ev("SubagentStop", agent_id="agent-%02d" % i) for i in range(7)]
                          + [ev("PreToolUse", agent_id="agent-11", tool_name="Read", tool_use_id="r")])
        self.assertEqual(len(os.listdir(agents_dir)), 5)
        self.assertEqual(self.last()["subAgentCount"], 5, "final server state must match the local count")

    def test_parallel_agent_tool_and_subagent_start_never_double_count(self):
        self.hook(ev("UserPromptSubmit"))
        self.run_parallel([ev("PreToolUse", tool_name="Agent", tool_use_id="tu%d" % i) for i in range(6)])
        self.assertEqual(self.last()["subAgentCount"], 6)
        self.run_parallel([ev("SubagentStart", agent_id="ag%d" % i) for i in range(6)])
        self.assertEqual(self.last()["subAgentCount"], 6)
        self.run_parallel([ev("SubagentStop", agent_id="ag%d" % i) for i in range(6)]
                          + [ev("PostToolUse", tool_name="Agent", tool_use_id="tu%d" % i) for i in range(6)])
        self.assertEqual(self.last()["subAgentCount"], 0)


# ----------------------------------------------------------------------------------------------
# Robustness: circuit breaker, garbage input, unreachable server
# ----------------------------------------------------------------------------------------------
class RobustnessTests(ReporterCase):
    def test_circuit_breaker_and_resync(self):
        dead = clean_env(AU_REPORTER_HOME=self.home, AU_SERVER="http://127.0.0.1:%d" % free_port(),
                         AU_HOST_ID="testhost")
        self.hook(ev("UserPromptSubmit", sid="other"))  # another live session, known to the server
        start = time.monotonic()
        info = self.hook(ev("UserPromptSubmit"), env=dead)
        self.assertTrue(info["post"].startswith("net:"), info)
        self.assertLess(time.monotonic() - start, 2.0)
        self.assertEqual(ur.breaker_state(self.home), "open")
        start = time.monotonic()
        info = self.hook(ev("PreToolUse", tool_name="Bash", tool_use_id="b"), env=dead)
        self.assertEqual(info["post"], "breaker")
        self.assertLess(time.monotonic() - start, 0.3, "open breaker must skip the network")
        # breaker expires; server is back: current session is sent and the others are re-synced
        past = time.time() - ur.BREAKER_SECONDS - 1
        os.utime(ur.breaker_path(self.home), (past, past))
        self.server.clear()
        info = self.hook(ev("PreToolUse", tool_name="Edit", tool_use_id="e"))
        self.assertEqual(info["post"], "ok")
        self.assertEqual(info.get("resync"), 1)
        self.assertIsNone(ur.breaker_state(self.home))
        self.assertEqual(self.last("s1")["detail"], "Edit")
        self.assertEqual(self.last("other")["status"], "working")

    def test_server_restart_triggers_resync(self):
        self.hook(ev("UserPromptSubmit", sid="a"))
        self.hook(ev("UserPromptSubmit", sid="b"))
        self.hook(ev("PreToolUse", sid="b", tool_name="Read", tool_use_id="1"))
        self.server.rev = 0  # broker restarted: rev starts again
        self.server.clear()
        info = self.hook(ev("PreToolUse", sid="b", tool_name="Edit", tool_use_id="2"))
        self.assertEqual(info.get("resync"), 1)
        self.assertEqual(self.last("a")["status"], "working")

    def test_http_errors_do_not_trip_breaker_for_client_errors(self):
        self.server.fail_status = 401
        info = self.hook(ev("UserPromptSubmit"))
        self.assertEqual(info["post"], "http:401")
        self.assertIsNone(ur.breaker_state(self.home))
        self.server.fail_status = 503
        self.hook(ev("PreToolUse", tool_name="Read", tool_use_id="1"))
        self.assertEqual(ur.breaker_state(self.home), "open")

    def test_garbage_stdin_exits_zero_silently(self):
        inputs = [b"", b"not json", b"\xff\xfe\x00\x01garbage", b"[1, 2, 3]", b'"just a string"',
                  b'{"hook_event_name": 5, "session_id": null}', b"{" * 5000, b"\x00" * 100000,
                  b'{"hook_event_name": "Stop"}', b'{"session_id": "x", "hook_event_name": "Bogus"}']
        for raw in inputs:
            proc = self.hook_process(raw)
            self.assertEqual(proc.stderr, b"")
        statuses = [e.get("sessionId") for e in self.server.events]
        self.assertEqual(statuses, [], "garbage must not produce updates")

    def test_oversized_input_is_salvaged(self):
        big = json.dumps(ev("PreToolUse", sid="big", tool_name="Read", tool_use_id="x",
                            tool_response="y" * (ur.MAX_PARSE + 10))).encode()
        self.hook_process(big)
        self.assertEqual(self.last("big")["detail"], "Read")

    def test_unreachable_server_and_missing_config(self):
        env = clean_env(AU_REPORTER_HOME=self.home, AU_SERVER="http://127.0.0.1:%d" % free_port())
        start = time.monotonic()
        self.hook_process(ev("UserPromptSubmit"), env=env)
        self.hook_process(ev("PreToolUse", tool_name="Bash", tool_use_id="x"), env=env)
        self.assertLess(time.monotonic() - start, 4.0)
        empty = clean_env(AU_REPORTER_HOME=os.path.join(self.tmp, "nothing"))
        self.hook_process(ev("UserPromptSubmit"), env=empty)
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "nothing", "state")))

    def test_disable_switch(self):
        self.hook_process(ev("UserPromptSubmit"), env=dict(self.env, AU_DISABLE="1"))
        self.assertEqual(self.server.requests, [])

    def test_debug_log_goes_to_file_not_stdout(self):
        self.hook_process(ev("UserPromptSubmit"), env=dict(self.env, AU_DEBUG="1"))
        with open(os.path.join(self.home, "reporter.log"), encoding="utf-8") as handle:
            self.assertIn("UserPromptSubmit", handle.read())

    def test_zombie_session_is_taken_offline_at_next_session_start(self):
        child = subprocess.Popen([sys.executable, "-c", "pass"])
        child.wait()  # a PID that is certainly gone now
        self.hook(ev("UserPromptSubmit", sid="zombie"))
        status_path = os.path.join(self.session_dir("zombie"), "status.json")
        with open(status_path, encoding="utf-8") as handle:
            status = json.load(handle)
        status.update(ppid=child.pid, ppidHits=2)
        with open(status_path, "w", encoding="utf-8") as handle:
            json.dump(status, handle)
        old = os.path.join(self.home, "state", "sessions", "ancient")
        os.makedirs(old)
        past = time.time() - ur.PRUNE_SECONDS - 10
        os.utime(old, (past, past))
        info = self.hook(ev("SessionStart", sid="fresh", source="startup"))
        self.assertEqual(info["housekeeping"], 1)
        self.assertEqual(self.last("zombie")["status"], "offline")
        self.assertFalse(os.path.exists(self.session_dir("zombie")))
        self.assertFalse(os.path.exists(old))

    def test_fast_json_matches_stdlib(self):
        samples = ['{"a": [1, 2.5, -3e2, true, false, null], "b": {"c": "\\u00e4\\n\\\\"}}', '  [ ]  ',
                   '"x"', '{"k": "\\ud83d\\ude00", "big": 12345678901234567890}']
        for text in samples:
            self.assertEqual(ur.json_loads(text), json.loads(text))
        for bad in ('{"a":}', '{"a": 1} x', '', 'nul'):
            with self.assertRaises(ValueError):
                ur.json_loads(bad)
        obj = {"s": "ä\"\\\n\x01", "n": [1, 2.5, None, True, False], "d": {"x": -1}}
        self.assertEqual(json.loads(ur.json_dumps(obj)), obj)


# ----------------------------------------------------------------------------------------------
# Installer
# ----------------------------------------------------------------------------------------------
FOREIGN_SETTINGS = {
    "model": "opus",
    "permissions": {"allow": ["Bash(npm test)"], "deny": ["Read(.env)"]},
    "env": {"FOO": "bar"},
    "hooks": {
        "PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "~/guard.sh"}]}],
        "Stop": [{"hooks": [{"type": "command", "command": "notify-send fertig", "timeout": 5}]}],
        "Notification": [{"matcher": "idle_prompt", "hooks": [{"type": "command", "command": "beep"}]}],
    },
    "statusLine": {"type": "command", "command": "~/status.sh"},
}


class InstallerTests(ReporterCase):
    def cli(self, *args, env=None, check=True):
        proc = subprocess.run([sys.executable, REPORTER] + list(args), stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, env=env or self.env, timeout=60)
        out, err = proc.stdout.decode("utf-8", "replace"), proc.stderr.decode("utf-8", "replace")
        if check:
            self.assertEqual(proc.returncode, 0, out + err)
        return proc.returncode, out, err

    def write_settings(self, data):
        path = os.path.join(self.tmp, "claude dir", "settings.json")  # path with a space
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(data, handle, indent=2)
        return path

    def read(self, path):
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)

    def own_handlers(self, settings):
        return [(event, group, handler) for event, groups in settings["hooks"].items() for group in groups
                for handler in group["hooks"] if ur.is_own_handler(handler)]

    def test_install_merge_idempotent_backup_and_uninstall(self):
        path = self.write_settings(FOREIGN_SETTINGS)
        python = r"C:\Program Files\Python 3.12\python.exe" if os.name == "nt" else "/opt/py thon/bin/python3"
        self.cli("install", "--server", self.server.url, "--settings", path, "--form", "exec", "--python", python)
        first = self.read(path)
        backups = [n for n in os.listdir(os.path.dirname(path)) if ".bak-" in n]
        self.assertEqual(len(backups), 1)
        self.assertEqual(self.read(os.path.join(os.path.dirname(path), backups[0])), FOREIGN_SETTINGS)
        # foreign settings and hooks are preserved
        for key in ("model", "permissions", "env", "statusLine"):
            self.assertEqual(first[key], FOREIGN_SETTINGS[key])
        for event, groups in FOREIGN_SETTINGS["hooks"].items():
            self.assertEqual(first["hooks"][event][:len(groups)], groups)
        own = self.own_handlers(first)
        self.assertEqual(sorted(e for e, _, _ in own), sorted(e for e, _ in ur.HOOK_EVENTS))
        launcher = os.path.join(self.home, ur.LAUNCHER_NAME)
        for event, group, handler in own:
            # exec form: interpreter path with spaces needs no quoting at all
            self.assertEqual(handler["command"], python)
            self.assertEqual(handler["args"], ["-I", "-S", launcher, "hook"])
            self.assertEqual("timeout" in handler, event != "SessionEnd")
        matchers = {e: g.get("matcher") for e, g, _ in own}
        self.assertEqual(matchers["PreToolUse"], None)
        self.assertIn("idle_prompt", matchers["Notification"])
        self.assertTrue(os.path.isfile(os.path.join(self.home, "universe_reporter.py")))
        self.assertEqual(self.read(os.path.join(self.home, "config.json"))["server"], self.server.url)
        # idempotent
        self.cli("install", "--server", self.server.url, "--settings", path, "--form", "exec", "--python", python)
        self.assertEqual(self.read(path), first)
        # uninstall restores the original content
        code, out, _ = self.cli("uninstall", "--settings", path)
        self.assertIn("Removed", out)
        self.assertEqual(self.read(path), FOREIGN_SETTINGS)
        code, out, _ = self.cli("uninstall", "--settings", path)
        self.assertIn("nothing changed", out)

    def test_installed_launcher_runs_as_configured(self):
        path = self.write_settings({})
        self.cli("install", "--server", self.server.url, "--settings", path, "--form", "exec")
        handler = self.own_handlers(self.read(path))[0][2]
        self.assertEqual(handler["command"], ur.interpreter_path())
        env = clean_env(AU_REPORTER_HOME=self.home, AU_HOST_ID="testhost")  # server from config.json
        proc = subprocess.run([handler["command"]] + handler["args"], input=json.dumps(ev("UserPromptSubmit")).encode(),
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, timeout=30)
        self.assertEqual((proc.returncode, proc.stdout, proc.stderr), (0, b"", b""))
        self.assertEqual(self.last()["status"], "working")
        pyc = os.listdir(os.path.join(self.home, "__pycache__"))
        self.assertTrue(any(n.startswith("universe_reporter.") for n in pyc), pyc)
        self.cli("uninstall", "--settings", path, "--purge")
        self.assertFalse(os.path.exists(self.home))
        self.assertNotIn("hooks", self.read(path))

    def test_shell_form_quoting(self):
        for windows in (True, False):
            python = r"C:\Program Files\Python\python.exe" if windows else "/opt/my python/bin/python3"
            script = r"C:\Users\Jane Doe\.agent-universe\universe_reporter_hook.py" if windows \
                else "/home/o'neil/.agent-universe/universe_reporter_hook.py"
            handler = ur.hook_handler("Stop", python, script, "shell", (2, 1, 300), windows=windows)
            argv = shlex.split(handler["command"])  # how sh / Git Bash tokenizes it
            expect = [python.replace("\\", "/"), script.replace("\\", "/")] if windows else [python, script]
            self.assertEqual(argv, [expect[0], "-I", "-S", expect[1], "hook", "--via-shell"])
            self.assertEqual(handler["onFailure"], "continue")
        plain = ur.hook_handler("Stop", "/usr/bin/python3", "/home/a/x.py", "shell", (2, 1, 100), windows=False)
        self.assertEqual(plain["command"], "/usr/bin/python3 -I -S /home/a/x.py hook --via-shell")
        self.assertNotIn("onFailure", plain)

    def test_dry_run_writes_nothing(self):
        path = self.write_settings(FOREIGN_SETTINGS)
        with open(path, "rb") as handle:
            before = handle.read()
        code, out, err = self.cli("install", "--server", self.server.url, "--settings", path, "--form", "exec",
                                  "--dry-run")
        with open(path, "rb") as handle:
            self.assertEqual(handle.read(), before)
        self.assertFalse(os.path.exists(self.home))
        result = json.loads(out)
        self.assertEqual(len(self.own_handlers(result)), len(ur.HOOK_EVENTS))
        self.assertIn("Dry run", err)

    def test_invalid_settings_are_not_touched(self):
        path = self.write_settings({})
        with open(path, "w", encoding="utf-8") as handle:
            handle.write('{"model": "opus",}')
        code, out, err = self.cli("install", "--server", self.server.url, "--settings", path, "--form", "exec",
                                  check=False)
        self.assertEqual(code, 1)
        self.assertIn("not valid JSON", err)
        with open(path, encoding="utf-8") as handle:
            self.assertEqual(handle.read(), '{"model": "opus",}')

    def test_print_config(self):
        code, out, _ = self.cli("print-config", "--form", "exec")
        block = json.loads(out)["hooks"]
        self.assertEqual(sorted(block), sorted(e for e, _ in ur.HOOK_EVENTS))


# ----------------------------------------------------------------------------------------------
# Configuration precedence and the CLI
# ----------------------------------------------------------------------------------------------
class ConfigTests(ReporterCase):
    def write_config(self, data):
        os.makedirs(self.home, exist_ok=True)
        with open(os.path.join(self.home, "config.json"), "w", encoding="utf-8") as handle:
            json.dump(data, handle)

    def send(self, *args, env):
        proc = subprocess.run([sys.executable, REPORTER, "send", "--status", "working", "--session", "cli"]
                              + list(args), stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, timeout=30)
        return proc.returncode, proc.stdout.decode("utf-8", "replace"), proc.stderr.decode("utf-8", "replace")

    def test_precedence_cli_over_env_over_file(self):
        dead = "http://127.0.0.1:%d" % free_port()
        self.write_config({"server": dead, "hostId": "from-file", "hostLabel": "File label"})
        base = clean_env(AU_REPORTER_HOME=self.home)
        with_env = dict(base, AU_SERVER=self.server.url, AU_HOST_ID="from-env")
        code, out, err = self.send("--host-id", "from-cli", env=with_env)
        self.assertEqual(code, 0, err)
        self.assertIn("OK:", out)
        self.assertEqual(self.server.events[-1]["hostId"], "from-cli")
        self.send(env=with_env)
        self.assertEqual(self.server.events[-1]["hostId"], "from-env")
        self.assertEqual(self.server.events[-1]["hostLabel"], "File label")
        self.send("--server", self.server.url, env=base)
        self.assertEqual(self.server.events[-1]["hostId"], "from-file")
        code, out, err = self.send("--timeout", "1", env=base)  # config.json server is down
        self.assertEqual(code, 1)
        self.assertIn("not reachable", err)

    def test_load_config_defaults_and_token(self):
        self.write_config({"token": "file-token", "idlePromptWaiting": True})
        cfg = ur.load_config(self.home, {"AU_SERVER": "server.local", "AU_TOKEN": "env-token"})
        self.assertEqual(cfg["server"], "http://server.local:8090")
        self.assertEqual(cfg["token"], "env-token")
        self.assertTrue(cfg["idlePromptWaiting"])
        self.assertEqual(cfg["hostId"], ur.hostname().lower())
        cfg = ur.load_config(self.home, {}, {"server": "https://x.example/au/", "token": "t"})
        self.assertEqual((cfg["server"], cfg["token"]), ("https://x.example/au", "t"))
        self.assertEqual(ur.normalize_server("192.168.1.10"), "http://192.168.1.10:8090")
        self.assertEqual(ur.normalize_server("[fe80::1]"), "http://[fe80::1]:8090")
        self.assertEqual(ur.normalize_server("http://server:80/"), "http://server:80")

    def test_send_token_header_and_fields(self):
        env = dict(self.env, AU_TOKEN="test-token-123")
        code, out, err = self.send("--agents", "3", "--title", "Demo", "--detail", "Bash", env=env)
        self.assertEqual(code, 0, err)
        method, path, headers, body = self.server.requests[-1]
        self.assertEqual((method, path), ("POST", "/api/events"))
        self.assertEqual(headers.get("Authorization"), "Bearer test-token-123")
        self.assertEqual(json.loads(body), {"hostId": "testhost", "sessionId": "cli", "status": "working",
                                            "hostLabel": "Test Host", "subAgentCount": 3, "title": "Demo",
                                            "detail": "Bash"})

    def test_send_errors(self):
        proc = subprocess.run([sys.executable, REPORTER, "send", "--session", "x"], stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, env=self.env, timeout=30)
        self.assertEqual(proc.returncode, 2)
        self.assertIn("error", proc.stderr.decode("utf-8", "replace"))
        self.server.fail_status = 400
        code, out, err = self.send(env=self.env)
        self.assertEqual(code, 1)
        self.assertIn("test error", err)

    def test_status_command(self):
        proc = subprocess.run([sys.executable, REPORTER, "status", "--settings", os.path.join(self.tmp, "none.json")],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=self.env, timeout=30)
        out = proc.stdout.decode("utf-8", "replace")
        self.assertEqual(proc.returncode, 0, out)
        self.assertIn("Server check", out)
        self.assertIn("OK", out)


# ----------------------------------------------------------------------------------------------
# Simulator
# ----------------------------------------------------------------------------------------------
class SimulatorTests(ReporterCase):
    def test_smoke_run(self):
        proc = subprocess.run([sys.executable, SIMULATOR, "--server", self.server.url, "--hosts", "2",
                               "--sessions", "1-3", "--speed", "40", "--duration", "1.2", "--seed", "7"],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
        out = proc.stdout.decode("utf-8", "replace")
        self.assertEqual(proc.returncode, 0, out + proc.stderr.decode("utf-8", "replace"))
        self.assertIn("Finished", out)
        events = self.server.events
        self.assertGreater(len(events), 5)
        seen = {}
        for event in events:
            self.assertIn(event["status"], VALID_STATUSES)
            self.assertTrue(event["hostId"].startswith("sim-"))
            seen[(event["hostId"], event["sessionId"])] = event["status"]
            if event["status"] != "offline":
                self.assertTrue(0 <= event["subAgentCount"] <= 8)
        self.assertTrue(all(status == "offline" for status in seen.values()), "all sessions end offline")
        self.assertTrue({"working"} & {e["status"] for e in events})


# ----------------------------------------------------------------------------------------------
# End to end against the real broker (skipped when server.py is missing)
# ----------------------------------------------------------------------------------------------
@unittest.skipUnless(os.path.isfile(SERVER), "server.py is missing")
class EndToEndTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="au-e2e-")
        env_file = os.path.join(cls.tmp, "empty.env")
        open(env_file, "w").close()
        cls.port = free_port()
        cls.url = "http://127.0.0.1:%d" % cls.port
        env = clean_env(AU_HOST="127.0.0.1", AU_PORT=str(cls.port), AU_DATA_FILE=os.path.join(cls.tmp, "hosts.json"),
                        AU_ENV_FILE=env_file, AU_LOG_LEVEL="warning")
        cls.proc = subprocess.Popen([sys.executable, SERVER], cwd=ROOT, env=env, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.PIPE)
        deadline = time.monotonic() + 15
        while True:
            try:
                with urllib.request.urlopen(cls.url + "/api/health", timeout=1) as response:
                    if json.loads(response.read())["status"] == "ok":
                        break
            except Exception:
                if cls.proc.poll() is not None or time.monotonic() > deadline:
                    err = cls.proc.stderr.read().decode("utf-8", "replace")
                    cls.tearDownClass()
                    raise unittest.SkipTest("server.py does not start: " + err[-500:])
                time.sleep(0.1)

    @classmethod
    def tearDownClass(cls):
        if cls.proc.poll() is None:
            cls.proc.terminate()
            try:
                cls.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                cls.proc.kill()
        cls.proc.stderr.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def state(self):
        with urllib.request.urlopen(self.url + "/api/state", timeout=3) as response:
            return json.loads(response.read())

    def session(self, sid):
        found = [s for s in self.state()["sessions"] if s["sessionId"] == sid]
        return found[0] if found else None

    def test_hook_cycle_against_real_server(self):
        env = clean_env(AU_REPORTER_HOME=os.path.join(self.tmp, "home"), AU_SERVER=self.url,
                        AU_HOST_ID="e2e-host", AU_HOST_LABEL="E2E Machine")

        def hook(event):
            info = ur.run_hook(json.dumps(event).encode(), env)
            self.assertIn(info.get("post"), ("ok", "ok+verify", "dedupe"), info)

        hook(ev("SessionStart", sid="e2e", source="startup"))
        self.assertEqual(self.session("e2e")["status"], "idle")
        self.assertEqual(self.session("e2e")["title"], "demo-project")
        hook(ev("UserPromptSubmit", sid="e2e"))
        hook(ev("PreToolUse", sid="e2e", tool_name="Agent", tool_use_id="a", tool_input={"subagent_type": "Explore"}))
        hook(ev("SubagentStart", sid="e2e", agent_id="x1", agent_type="Explore"))
        session = self.session("e2e")
        self.assertEqual((session["status"], session["subAgentCount"], session["detail"]),
                         ("working", 1, "Agent: Explore"))
        hook(ev("PermissionRequest", sid="e2e", tool_name="Bash"))
        self.assertEqual(self.session("e2e")["status"], "waiting")
        hook(ev("SubagentStop", sid="e2e", agent_id="x1"))
        hook(ev("Stop", sid="e2e", background_tasks=[]))
        session = self.session("e2e")
        self.assertEqual((session["status"], session["subAgentCount"], session["novaCount"]), ("idle", 0, 1))
        host = [h for h in self.state()["hosts"] if h["id"] == "e2e-host"][0]
        self.assertEqual(host["label"], "E2E Machine")
        hook(ev("SessionEnd", sid="e2e", reason="other"))
        self.assertIsNone(self.session("e2e"))

    def test_simulator_against_real_server(self):
        proc = subprocess.run([sys.executable, SIMULATOR, "--server", self.url, "--hosts", "2", "--sessions", "2-3",
                               "--speed", "40", "--duration", "1", "--seed", "1", "--quiet"],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
        out = proc.stdout.decode("utf-8", "replace")
        self.assertEqual(proc.returncode, 0, out)
        self.assertIn(" 0 errors", out)
        self.assertEqual([s for s in self.state()["sessions"] if s["hostId"].startswith("sim-")], [])


if __name__ == "__main__":
    unittest.main()
