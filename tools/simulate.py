#!/usr/bin/env python3
"""Agent Universe traffic simulator.

Generates realistic session traffic against a running broker (POST /api/events) for demos and
tests: several hosts with a few sessions each that cycle through
idle -> working (sub-agents spawn and merge, sometimes waiting for input) -> supernova -> idle,
while sessions join and leave now and then. Ctrl+C (or --duration) takes every simulated
session offline again.

Standard library only; runs on Windows (`python tools/simulate.py`), macOS and Linux
(`python3 tools/simulate.py`), Python >= 3.8.
"""

import argparse
import json
import random
import signal
import sys
import time
import urllib.error
import urllib.request

DEFAULT_SERVER = "http://127.0.0.1:8090"
TICK = 0.1  # seconds between scheduler passes
BATCH = 64  # the server accepts up to 64 updates per request
MAX_AGENTS = 8

PROJECTS = ("agent-universe", "web-shop", "chat-app", "design-system", "metrics-dashboard", "image-service",
            "todo-app", "photo-sorter", "mobile-app", "data-pipeline", "blog", "dotfiles")
TOOLS = (("Read", 6), ("Edit", 5), ("Bash", 4), ("Grep", 3), ("Glob", 2), ("Write", 2),
         ("WebFetch", 1), ("WebSearch", 1), ("TodoWrite", 1))
AGENT_TYPES = ("Explore", "general-purpose", "Plan", "code-reviewer", "test-runner")
WAIT_REASONS = ("Bash", "AskUserQuestion", "Edit", "ExitPlanMode", "WebFetch")
STATUS_TEXT = {"idle": "idle", "working": "working", "waiting": "waiting for input", "offline": "offline"}


def normalize_server(url):
    url = url.strip()
    if "://" not in url:
        hostport = url.split("/", 1)[0]
        has_port = "]:" in hostport if hostport.startswith("[") else ":" in hostport
        if not has_port:
            url = hostport + ":8090" + url[len(hostport):]
        url = "http://" + url
    return url.rstrip("/")


def parse_range(text):
    try:
        if "-" in text:
            low, high = (int(part) for part in text.split("-", 1))
        else:
            low = high = int(text)
    except ValueError:
        raise argparse.ArgumentTypeError("expected MIN-MAX or a number, e.g. 1-4")
    if low < 0 or high < low or high > 32:
        raise argparse.ArgumentTypeError("invalid range (0 <= MIN <= MAX <= 32)")
    return low, high


def positive_float(text):
    try:
        value = float(text)
    except ValueError:
        raise argparse.ArgumentTypeError("not a number: %s" % text)
    if value <= 0:
        raise argparse.ArgumentTypeError("must be greater than 0")
    return value


class Simulation(object):
    def __init__(self, args, out=print):
        self.args = args
        self.out = out
        self.rng = random.Random(args.seed)
        self.server = normalize_server(args.server)
        self.hosts = []  # list of dicts: id, label, sessions, next_tab, next_membership
        self.pending = []
        self.resync_needed = False
        self.retry_at = 0.0  # back off while the server is unreachable
        self.stats = {"updates": 0, "requests": 0, "errors": 0, "novas": 0, "joins": 0, "leaves": 0}
        self.last_error_note = 0.0

    # -- time helpers ----------------------------------------------------------------------------
    def dur(self, low, high):
        return self.rng.uniform(low, high) / self.args.speed

    def tool(self):
        names = [name for name, _ in TOOLS]
        weights = [weight for _, weight in TOOLS]
        return self.rng.choices(names, weights)[0]

    def log(self, session, text):
        if not self.args.quiet:
            self.out("[%s] %s/%s (%s): %s" % (time.strftime("%H:%M:%S"), session["host"]["id"],
                                             session["id"], session["title"], text))

    # -- sessions --------------------------------------------------------------------------------
    def setup(self, now):
        low, high = self.args.sessions
        for index in range(1, self.args.hosts + 1):
            host = {"id": "sim-%d" % index, "label": "Sim machine %d" % index, "sessions": [],
                    "next_tab": 1, "next_membership": now + self.dur(20, 60)}
            self.hosts.append(host)
            for _ in range(self.rng.randint(low, high)):
                self.join(host, now)

    def payload(self, session, status=None):
        return {"hostId": session["host"]["id"], "hostLabel": session["host"]["label"],
                "sessionId": session["id"], "status": status or session["status"],
                "subAgentCount": session["agents"], "title": session["title"], "detail": session["detail"]}

    def emit(self, session, status=None):
        self.pending.append(self.payload(session, status))

    def join(self, host, now):
        session = {"host": host, "id": "tab-%d" % host["next_tab"], "title": self.rng.choice(PROJECTS),
                   "status": "idle", "agents": 0, "detail": "", "next": now + self.dur(2, 10),
                   "work_end": 0.0}
        host["next_tab"] += 1
        host["sessions"].append(session)
        self.stats["joins"] += 1
        self.emit(session)
        self.log(session, "new session")

    def leave(self, host, session):
        host["sessions"].remove(session)
        self.stats["leaves"] += 1
        self.pending.append({"hostId": host["id"], "sessionId": session["id"], "status": "offline"})
        self.log(session, "session ended")

    def set_status(self, session, status, detail):
        old = session["status"]
        session["status"], session["detail"] = status, detail
        self.emit(session)
        text = "%s -> %s" % (STATUS_TEXT[old], STATUS_TEXT[status]) if old != status else STATUS_TEXT[status]
        self.log(session, text + (" · " + detail if detail else ""))

    def step(self, session, now):
        if now < session["next"]:
            return
        status = session["status"]
        if status == "idle":
            session["work_end"] = now + self.dur(15, 60)
            self.set_status(session, "working", self.tool())
            session["next"] = now + self.dur(0.8, 3.5)
        elif status == "waiting":
            self.set_status(session, "working", self.tool())
            session["next"] = now + self.dur(0.8, 3.5)
        elif now >= session["work_end"]:
            if session["agents"] > 0:  # planets merge back before the task completes
                session["agents"] -= 1
                self.emit(session)
                self.log(session, "sub-agent finished (%d active)" % session["agents"])
                session["next"] = now + self.dur(0.4, 1.5)
            else:
                session["status"], session["detail"] = "idle", ""
                self.emit(session, "supernova")
                self.stats["novas"] += 1
                self.log(session, "supernova – task completed")
                session["next"] = now + self.dur(4, 15)
        else:
            roll = self.rng.random()
            if roll < 0.07:
                self.set_status(session, "waiting", self.rng.choice(WAIT_REASONS))
                session["next"] = now + self.dur(3, 12)
                return
            if roll < 0.30 and session["agents"] < MAX_AGENTS:
                spawned = min(self.rng.randint(1, 3), MAX_AGENTS - session["agents"])
                session["agents"] += spawned
                session["detail"] = "Agent: " + self.rng.choice(AGENT_TYPES)
                self.emit(session)
                self.log(session, "%d sub-agent(s) started (%d active)" % (spawned, session["agents"]))
            elif roll < 0.45 and session["agents"] > 0:
                session["agents"] -= 1
                self.emit(session)
                self.log(session, "sub-agent finished (%d active)" % session["agents"])
            else:
                session["detail"] = self.tool()
                self.emit(session)
            session["next"] = now + self.dur(0.8, 3.5)

    def membership(self, host, now):
        if now < host["next_membership"]:
            return
        host["next_membership"] = now + self.dur(20, 60)
        low, high = self.args.sessions
        count = len(host["sessions"])
        if count < high and (count <= low or self.rng.random() < 0.5):
            self.join(host, now)
        elif count > low:
            idle = [s for s in host["sessions"] if s["status"] == "idle"] or host["sessions"]
            self.leave(host, self.rng.choice(idle))

    def snapshot(self):
        return [self.payload(s) for host in self.hosts for s in host["sessions"]]

    # -- network ---------------------------------------------------------------------------------
    def post(self, items):
        data = json.dumps(items if len(items) > 1 else items[0]).encode("utf-8")
        request = urllib.request.Request(self.server + "/api/events", data=data, method="POST",
                                         headers={"Content-Type": "application/json",
                                                  "User-Agent": "agent-universe-simulator/1.0"})
        if self.args.token:
            request.add_header("Authorization", "Bearer " + self.args.token)
        self.stats["requests"] += 1
        try:
            with urllib.request.urlopen(request, timeout=3) as response:
                response.read()
            self.stats["updates"] += len(items)
            return True
        except urllib.error.HTTPError as exc:
            try:
                message = json.loads(exc.read().decode("utf-8")).get("error", "")
            except Exception:
                message = ""
            self.note_error("the server answered with HTTP %d %s" % (exc.code, message))
            return exc.code == 400  # invalid data would fail forever; don't retry it
        except (urllib.error.URLError, OSError) as exc:
            reason = getattr(exc, "reason", exc)
            self.note_error("server %s is not reachable (%s) – still trying …" % (self.server, reason))
            return False

    def note_error(self, text):
        self.stats["errors"] += 1
        now = time.monotonic()
        if now - self.last_error_note > 10:
            self.last_error_note = now
            self.out("Warning: " + text)

    def flush(self):
        if self.resync_needed:  # after an outage: send the complete current picture
            self.pending = self.snapshot() + [p for p in self.pending if p["status"] == "offline"]
        items, self.pending = self.pending, []
        ok = True
        for start in range(0, len(items), BATCH):
            ok = self.post(items[start:start + BATCH]) and ok
            if not ok:
                break
        self.resync_needed = not ok

    def shutdown(self):
        offline = [{"hostId": host["id"], "sessionId": s["id"], "status": "offline"}
                   for host in self.hosts for s in host["sessions"]]
        for start in range(0, len(offline), BATCH):
            self.post(offline[start:start + BATCH])
        return len(offline)

    # -- main loop -------------------------------------------------------------------------------
    def run(self):
        start = time.monotonic()
        self.setup(start)
        self.out("Simulator running: %d machines, %d–%d sessions per machine, speed ×%g, server %s%s" % (
            self.args.hosts, self.args.sessions[0], self.args.sessions[1], self.args.speed, self.server,
            ", duration %g s" % self.args.duration if self.args.duration else " – press Ctrl+C to stop"))
        try:
            while True:
                now = time.monotonic()
                for host in self.hosts:
                    for session in list(host["sessions"]):
                        self.step(session, now)
                    self.membership(host, now)
                if (self.pending or self.resync_needed) and now >= self.retry_at:
                    self.flush()
                    self.retry_at = now + 2.0 if self.resync_needed else 0.0
                if self.args.duration and now - start >= self.args.duration:
                    break
                time.sleep(TICK)
        except KeyboardInterrupt:
            self.out("Stopping – signing off all sessions …")
        gone = self.shutdown()
        s = self.stats
        self.out("Finished: %d updates in %d requests, %d supernovae, %d sessions started, %d ended, "
                 "%d signed off, %d errors." % (s["updates"], s["requests"], s["novas"], s["joins"],
                                                s["leaves"], gone, s["errors"]))
        return 0


def build_parser():
    parser = argparse.ArgumentParser(
        prog="simulate.py",
        description="Generates realistic test traffic for the Agent Universe dashboard.")
    parser.add_argument("--server", default=DEFAULT_SERVER, help="server address (default %s)" % DEFAULT_SERVER)
    parser.add_argument("--token", default="", help="token, if the server requires AU_TOKEN")
    parser.add_argument("--hosts", type=int, default=3, help="number of simulated machines (default 3)")
    parser.add_argument("--sessions", type=parse_range, default=(1, 3),
                        help="sessions per machine as MIN-MAX (default 1-3)")
    parser.add_argument("--speed", type=positive_float, default=1.0, help="time-lapse factor (default 1)")
    parser.add_argument("--duration", type=float, default=0.0,
                        help="run time in seconds, then sign everything off (default: until Ctrl+C)")
    parser.add_argument("--seed", type=int, default=None, help="random seed for reproducible runs")
    parser.add_argument("--quiet", action="store_true", help="only print the start and end messages")
    return parser


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="replace") if stream.isatty() else stream.reconfigure(
                encoding="utf-8", errors="replace")
        except Exception:
            pass
    args = build_parser().parse_args(argv)
    if not 1 <= args.hosts <= 64:
        print("Error: --hosts must be between 1 and 64.", file=sys.stderr)
        return 2
    if args.hosts * args.sessions[1] > 256:
        print("Error: at most 256 sessions in total (server limit).", file=sys.stderr)
        return 2

    def on_term(signum, frame):  # systemd/docker stop -> same cleanup as Ctrl+C
        raise KeyboardInterrupt

    try:
        signal.signal(signal.SIGTERM, on_term)
    except (ValueError, OSError, AttributeError):
        pass
    return Simulation(args, out=lambda text: print(text, flush=True)).run()


if __name__ == "__main__":
    sys.exit(main())
