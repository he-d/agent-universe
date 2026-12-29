# Agent Universe

Agent Universe shows all your running coding-agent sessions as a living universe. Every machine (host) gets its own base colour. Every session, meaning every terminal tab with an agent, shines as a star in that colour. Sub-agents orbit their star as planets on random, tilted ellipses. The whole universe slowly rotates counter-clockwise around an invisible centre.

Run it on your own computer with Docker or plain Python, or on an always-on machine that collects the sessions of your whole network.

[![Demo: three hosts with working sessions as black holes, a waiting session and a supernova with a gamma-ray burst](docs/demo.webp)](docs/demo.mp4)

*30 seconds of the demo mode (`/?demo=1&seed=11`). Click the preview for the full-resolution video ([`docs/demo.mp4`](docs/demo.mp4), 1080p).*

| Status | Appearance |
| --- | --- |
| **Idle** (`idle`) | A calm star with a sharp edge and a clean glow that breathes slowly. |
| **Working** (`working`) | The core becomes a black hole with a swirling accretion disk. It distorts the background and pulls in dust. |
| **Waiting for input** (`waiting`) | The star swells in its colour and pulses erratically. A banner appears at the top and the tab title shows the count. |
| **Supernova** (`supernova`) | The task is done. The planets fall into the core, the star goes dark, a vertical gamma-ray burst erupts in the host colour, then the star calmly forms again. |

New sub-agents detach from the core like drops, finished ones flow back. New sessions ignite, ended ones fade away.

The project has three parts.

| Part | Runs on | Purpose |
| --- | --- | --- |
| `server.py` | Your computer or any always-on machine | The broker. Accepts status updates via HTTP POST, assigns host colours, keeps the state in memory and pushes it over WebSocket. Also serves the dashboard. It does not render any graphics. |
| `web/` | Browser | The dashboard with WebGL2 rendering and a crisp text layer. No external libraries, no internet connection needed. |
| `reporter/universe_reporter.py` | Every machine with coding agents | Reports Claude Code sessions to the broker through hooks. Other agents and scripts use `send` or plain HTTP. |

The broker only needs Python 3.9 or newer and no additional packages. It uses about 20 MB of memory and only writes to disk when a new host appears or a host label changes, so a small device such as a Raspberry Pi is enough. The default port is **8090**.

## Quick start on your computer

### 1. Start the broker

Get the code first.

```bash
git clone https://github.com/he-d/agent-universe.git
cd agent-universe
```

**With Docker** (Docker Desktop on Windows and macOS, or Docker Engine with the Compose plugin on Linux):

```bash
docker compose up -d
```

The container starts again automatically together with Docker. By default it is only reachable from your own computer.

**Without Docker**, with Python 3.9 or newer (on Windows the command is `python` instead of `python3`):

```bash
python3 server.py
```

This way the broker listens on all network interfaces. Set `AU_HOST=127.0.0.1` in a `.env` file (see [Configuration](#configuration)) to keep it on your computer.

Open **http://localhost:8090**. Press `D` to watch the demo while there are no sessions yet.

### 2. Connect Claude Code

The reporter always runs directly on the machine where Claude Code runs, not in the container. It needs Python 3.8 or newer.

```bash
python3 reporter/universe_reporter.py install --server http://localhost:8090
```

Every Claude Code session on this computer now shows up as a star. See [Connecting machines](#connecting-machines) for details and for removing it again.

## One dashboard for several machines

Run the broker on a machine that is always on, for example a home server, a virtual machine or a Raspberry Pi, and connect every development machine to it. The examples use `192.168.1.10` as the address of that machine. A DHCP reservation in your router keeps the address stable.

The dashboard has no login. Everyone who can reach the port can see the session overview. Only run it in a network you trust and do not forward the port to the internet.

### As a systemd service

Works on Debian, Ubuntu, Raspberry Pi OS and other Linux systems with systemd and Python 3.9 or newer. If Python is missing, the script installs it with `apt`.

```bash
git clone https://github.com/he-d/agent-universe.git
cd agent-universe
sudo bash setup.sh
```

Use `sudo bash setup.sh --port 8095` to choose a different port for the first installation. The script checks whether another program uses the port and stops with a message in that case. At the end it prints the address of the dashboard and of the POST endpoint.

To update, run `git pull` and `sudo bash setup.sh` again. The script replaces `server.py` and the `web/` folder completely. Your configuration and the stored host colours are kept.

| Component | Path or name |
| --- | --- |
| Application | `/opt/agent-universe/` with `server.py` and `web/` |
| Host colours and labels | `/var/lib/agent-universe/hosts.json` |
| Configuration | `/etc/agent-universe.env` |
| System service | `agent-universe.service` |
| Service account | `agent-universe` |

The service starts at boot and after a crash. It runs without root privileges, may only write to its data directory and is limited to 128 MB of memory.

```bash
# Status and latest log entries
sudo systemctl status agent-universe --no-pager
sudo journalctl -u agent-universe -n 50 --no-pager

# Edit the configuration and restart the service
sudo nano /etc/agent-universe.env
sudo systemctl restart agent-universe

# Stop the service and disable the automatic start
sudo systemctl disable --now agent-universe
```

### With Docker

Create a file named `.env` next to `compose.yaml` to open the container to your network, then start it with `docker compose up -d`.

```dotenv
AU_BIND_IP=0.0.0.0
# AU_PUBLISHED_PORT=8090
# AU_TOKEN=a-long-random-token
```

Compose also reads `AU_SESSION_TTL`, `AU_ALLOWED_ORIGINS`, `AU_ALLOWED_HOSTS`, `AU_MAX_CLIENTS` and `AU_LOG_LEVEL` from this file. Apply changes with `docker compose up -d`.

The container has a read-only file system, runs as an unprivileged user and is limited to 128 MB of memory. The host colours are stored in the Docker volume `data`.

```bash
docker compose logs --tail=50 -f            # follow the log
git pull && docker compose up -d --build    # update
docker compose down                         # stop, the volume is kept
```

## Using the dashboard

You need a current browser with WebGL2, for example Chrome, Edge, Firefox or Safari. Without WebGL2 the dashboard shows a simpler canvas rendering with the same information.

| Address | Effect |
| --- | --- |
| `/?server=192.168.1.10:8090` | Connects to a different broker, in case you open the dashboard from another server. The browser remembers the address. `?server=` without a value resets it. |
| `/?demo=1` | Starts a demo without a broker. With `&seed=7` it always plays the same way. |
| `/?renderer=fallback` | Forces the simple canvas rendering. |
| `/?debug=1` | Shows the frame rate and rendering details. |

| Input | Effect |
| --- | --- |
| `H` | Show or hide the text layer |
| `F` | Fullscreen |
| `D` | Switch between demo and live data |
| `R` or double-click | Reset the camera |
| Mouse wheel | Zoom |
| Pointer over a star | Show details. A click pins the card, `Esc` closes it. |

The connection status is at the top left, the key figures at the top right, the hosts at the bottom left and the latest events at the bottom right. Every star has a label with host, project, status, number of sub-agents, time in the current status and the tool in use. If the connection drops, the dashboard reconnects automatically. If your operating system is set to reduced motion, everything moves more slowly and without flashes.

## Connecting machines

Run the installation once on every machine, in the project folder. Replace the address with that of your broker.

```powershell
# Windows
python reporter\universe_reporter.py install --server http://192.168.1.10:8090
```

```bash
# macOS and Linux
python3 reporter/universe_reporter.py install --server http://192.168.1.10:8090
```

The installation copies the reporter to `~/.agent-universe/`, writes `config.json` there and adds the hooks to `~/.claude/settings.json`. Before that it creates a backup named `settings.json.bak-<timestamp>`. Other settings and hooks stay unchanged. Running Claude Code sessions pick up the hooks automatically. With `--dry-run` you see the changed `settings.json` without anything being written.

| Option | Purpose |
| --- | --- |
| `--token TOKEN` | Token, if `AU_TOKEN` is set on the broker |
| `--host-id ID` | Identifier of the machine. The default is the computer name in lower case. |
| `--host-label NAME` | Display name of the machine, for example `"Work laptop"` |
| `--idle-prompt-waiting` | Also show a session as waiting when Claude Code has been waiting for your next prompt for a while. By default a star only waits for questions and permission prompts. |
| `--form shell` | Hook form for Claude Code before version 2.1.139. By default the installer picks the right form. |

Then check the connection.

```bash
python ~/.agent-universe/universe_reporter.py status
```

The command shows the configuration, the installed hooks and the result of `GET /api/health`.

Claude Code reports these events:

| Event in Claude Code | Status in the dashboard |
| --- | --- |
| Session starts | Idle, the title is the name of the project folder |
| You send a prompt, a tool runs | Working, with the tool name |
| Permission prompt, question (`AskUserQuestion`), plan approval | Waiting for input |
| Sub-agent starts or ends | A planet appears or disappears |
| Claude Code has finished its answer | Supernova, then idle |
| Session ends | The star fades away |

A hook run takes about 0.1 seconds and only sends something when a visible detail changes. If the broker is not reachable, the reporter does not try again for 30 seconds after a failure, so it does not slow down Claude Code. The environment variable `AU_DISABLE=1` turns it off temporarily. With `AU_DEBUG=1` it writes a log to `~/.agent-universe/reporter.log`.

### What is transmitted

Only the machine identifier and name, the Claude Code session ID, the name of the project folder, the status, the number of sub-agents and the name of the tool in use, for example `Bash` or `Agent: Explore`. Commands, prompts, file paths and file contents never leave the machine.

### Uninstalling

Use `uninstall` to remove the hooks. With `--purge` the reporter also deletes its files and signs off the local sessions.

```bash
python ~/.agent-universe/universe_reporter.py uninstall
python ~/.agent-universe/universe_reporter.py uninstall --purge
```

### Other agents and scripts

With `send`, any script can report a status. The command takes the server, token and machine identifier from its options, from the environment variables `AU_SERVER`, `AU_TOKEN`, `AU_HOST_ID` and `AU_HOST_LABEL`, or from `~/.agent-universe/config.json`, in this order.

```bash
python ~/.agent-universe/universe_reporter.py send --session codex-1 --status working --agents 2 --title my-project --detail Bash
python ~/.agent-universe/universe_reporter.py send --session codex-1 --status done
python ~/.agent-universe/universe_reporter.py send --session codex-1 --status offline
```

The same call works without an installation: use `reporter/universe_reporter.py` from the project folder together with `--server`.

## API

### Reporting a status: `POST /api/events`

The body is a JSON object or a list of at most 64 objects. The service validates a list completely and only applies it if all entries are valid. The body may be at most 64 KiB. The `Content-Type` is not checked as long as the body is valid JSON in UTF-8.

```json
{
  "hostId": "machine_1",
  "sessionId": "terminal_tab_4",
  "status": "working",
  "subAgentCount": 3
}
```

| Field | Required | Format | Meaning |
| --- | --- | --- | --- |
| `hostId` | yes | string, 1 to 64 characters | Machine. A new host automatically gets its own base colour. |
| `sessionId` | yes | string, 1 to 64 characters | Terminal tab or agent session. Every session appears as a star. |
| `status` | yes | string | `idle`, `working`, `waiting`, `supernova` or `offline`. Not case-sensitive. |
| `subAgentCount` | no | integer from 0 to 999 | Number of sub-agents. Without the field the previous value is kept. The dashboard shows at most 12 planets per star, the label shows the real number. |
| `title` | no | string, at most 80 characters | Display name, for example the project folder. `""` or `null` clears it. |
| `detail` | no | string, at most 120 characters | Current activity, for example the tool name. `""` or `null` clears it. |
| `hostLabel` | no | string, at most 40 characters | Display name of the host. The service stores it permanently. `""` restores the `hostId`. |

The service trims leading and trailing spaces. Control characters are not allowed. Unknown fields are ignored.

| Status | Aliases | Effect |
| --- | --- | --- |
| `idle` | `ready`, `online` | The star rests. |
| `working` | `busy`, `running`, `thinking` | The star becomes a vortex. |
| `waiting` | `input`, `needs_input`, `needs-input`, `blocked`, `permission`, `question` | The star pulses and demands attention. |
| `supernova` | `done`, `finished`, `complete`, `completed` | Supernova, then the session is `idle` again. Without `subAgentCount` the service sets the sub-agents to 0. |
| `offline` | `ended`, `closed`, `exit`, `stopped`, `gone` | The session disappears. |

On success the service answers with `{"ok":true,"rev":12,"accepted":1}`. On errors the response contains `{"error":"…"}` with a message. The status codes are 400 for invalid data, 401 for a missing or wrong token, 403 for an origin that is not allowed or an unknown host name, 413 for a body that is too large and 429 for too many requests. Each sender may send 20 requests per second, with short bursts of up to 60. At most 256 sessions and 64 hosts with active sessions fit into the universe. A session without updates disappears after six hours.

```bash
curl -X POST http://localhost:8090/api/events \
  -H 'Content-Type: application/json' \
  -d '{"hostId":"machine_1","sessionId":"terminal_tab_4","status":"working","subAgentCount":3,"title":"agent-universe"}'

# With a token
curl -X POST http://localhost:8090/api/events \
  -H 'Authorization: Bearer a-long-random-token' \
  -d '{"hostId":"machine_1","sessionId":"terminal_tab_4","status":"done"}'
```

```powershell
$body = @{ hostId = 'machine_1'; sessionId = 'terminal_tab_4'; status = 'waiting'; subAgentCount = 2; hostLabel = 'Workstation' } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri 'http://localhost:8090/api/events' `
  -ContentType 'application/json; charset=utf-8' -Body $body
# With a token, add: -Headers @{ Authorization = 'Bearer a-long-random-token' }
```

In Windows PowerShell 5.1, always specify `charset=utf-8` so that non-ASCII characters arrive correctly.

### Reading the state and live data

`GET /api/state` returns the complete state with all hosts and sessions. `GET /api/health` returns a short overview without session data, for example `{"status":"ok","version":"1.0.0","uptime":3600,"hosts":2,"sessions":5,"clients":1}`. Both work without a token.

The dashboard connects to the WebSocket `ws://localhost:8090/ws`. Right after the connection is established the service sends the complete state. After every change a new state follows within about 50 milliseconds, together with the events since the last message: `host`, `join`, `status`, `agents`, `nova` and `leave`. Every 20 seconds the service sends `{"type":"heartbeat",…}`. It answers `{"type":"ping"}` with `{"type":"pong",…}`. The WebSocket does not accept status updates.

Browsers may use the API from a different origin (CORS) if their address is local, for example `192.168.x.x`, `10.x.x.x`, `localhost`, a plain host name or a name ending in `.local`, `.lan`, `.home.arpa` or `.internal`. Use `AU_ALLOWED_ORIGINS` to allow further origins. Scripts without an `Origin` header are always allowed.

## Configuration

Started directly, `server.py` reads the file `.env` in the project folder. The systemd service reads `/etc/agent-universe.env`. For Docker, see [With Docker](#with-docker). `.env.example` is a template with all settings. The environment variable `AU_ENV_FILE` selects a different file. Environment variables that are already set always take precedence.

| Variable | Default | Purpose |
| --- | --- | --- |
| `AU_HOST` | `0.0.0.0` | Listen on all network interfaces. With `127.0.0.1` the service is only reachable from its own machine. |
| `AU_PORT` | `8090` | HTTP port between 1024 and 65535. Without `AU_PORT`, `PORT` applies. |
| `AU_TOKEN` | empty | Optional shared token for `POST /api/events`. The dashboard, `/api/state`, `/api/health` and the WebSocket stay reachable without a token. |
| `AU_SESSION_TTL` | `21600` | Seconds without an update until a session disappears. `0` means never. |
| `AU_DATA_FILE` | `data/hosts.json` next to `server.py` | Stored host colours and labels. The systemd service uses `/var/lib/agent-universe/hosts.json`. |
| `AU_WEB_DIR` | `web/` next to `server.py` | Dashboard files. |
| `AU_ALLOWED_ORIGINS` | empty | Additional allowed origins for browser requests, separated by commas. `*` allows every origin, `null` allows locally opened files. |
| `AU_ALLOWED_HOSTS` | empty | Additional host names under which the dashboard may be reached (protection against DNS rebinding). Local IP addresses and local names already work. `*` disables the check. |
| `AU_MAX_CLIENTS` | `64` | Maximum number of dashboards connected at the same time. |
| `AU_LOG_LEVEL` | `info` | `debug`, `info` or `warning`. With `info` the service does not log individual requests. |
| `AU_PUBLIC_URL` | detected | Address shown in the startup log. |

To use a token, add for example `AU_TOKEN=a-long-random-token` to the configuration and restart the service. Use a token without quotes or spaces. HTTP transmits the token unencrypted, so only use it in your own network.

## Troubleshooting

- **The dashboard is not reachable.** Check that the broker is running, that the address is right and that a firewall is not blocking the port. With Docker, other machines only get access after you set `AU_BIND_IP=0.0.0.0`.
- **The port is already in use.** Choose another one with `AU_PORT`, or with `AU_PUBLISHED_PORT` for Docker.
- **A session is stuck.** It disappears on its own after `AU_SESSION_TTL` seconds. Restarting the broker clears all sessions at once, the host colours are kept.
- **A host should have a different colour.** Stop the broker, change the `hue` value (0 to 360) in `hosts.json` and start it again.
- **`hosts.json` is corrupt.** The service renames it to `hosts.json.corrupt-<timestamp>`, logs a warning and assigns new colours.

## Simulator

`tools/simulate.py` generates realistic test traffic with several machines, sessions, sub-agents, waiting states and supernovae. It lets you see the universe before any real machine is connected.

```bash
python3 tools/simulate.py
python3 tools/simulate.py --server http://192.168.1.10:8090 --hosts 4 --sessions 1-3 --speed 3
```

| Option | Default | Purpose |
| --- | --- | --- |
| `--server` | `http://127.0.0.1:8090` | Address of the broker |
| `--token` | empty | Token, if `AU_TOKEN` is set |
| `--hosts` | `3` | Number of simulated machines |
| `--sessions` | `1-3` | Sessions per machine |
| `--speed` | `1` | Time-lapse factor |
| `--duration` | until Ctrl+C | Run time in seconds |
| `--seed` | random | Reproducible run |
| `--quiet` | off | Less output |

Ctrl+C signs off all simulated sessions cleanly.

## Development

```bash
python3 -m unittest discover -s tests -v
bash -n setup.sh
```

The concurrency tests of the reporter start many processes at once and can fail on a machine under heavy load.

### Optional browser test

`tests/browser_check.mjs` checks the dashboard end to end in a real browser. It uses Node.js 22 or newer and a Chromium browser with a debugging port, and needs no npm packages. The test only accepts a broker on a loopback address without sessions, and at the end it signs off all sessions it created.

Start a test broker with its own data file in one terminal and a browser in a second one.

```bash
QA=$(mktemp -d)
AU_HOST=127.0.0.1 AU_PORT=18092 AU_DATA_FILE="$QA/hosts.json" python3 server.py
```

```bash
chromium --headless=new --remote-debugging-port=9242 --user-data-dir="$(mktemp -d)" --no-first-run \
  --hide-scrollbars --use-angle=swiftshader --enable-unsafe-swiftshader about:blank
```

Then run this command in the project folder.

```bash
APP_URL=http://127.0.0.1:18092 CDP_URL=http://127.0.0.1:9242 node tests/browser_check.mjs
```

The commands for PowerShell are at the top of the test file. On a machine with a graphics card you can omit the two SwiftShader options. The test reports two hosts with three sessions through the real API and goes through working with sub-agents, waiting, the four phases of the supernova and signing off. It checks the orbits and the counter-clockwise rotation, the text layer, the canvas rendering and the browser console. Screenshots in three screen sizes are saved to the temporary directory, or to `QA_OUTPUT` if it is set.

### Render lab

**http://localhost:8090/dev/lab.html** is the test bench of the renderer. It shows the renderer without a broker, using generated scenes. Sliders control working, waiting, the metaball transition, the tilt of the accretion disk, time scale and quality. Buttons trigger a supernova, detach sub-agents and test the loss of the WebGL context.

| Parameter | Effect |
| --- | --- |
| `?preset=` | `idle`, `working`, `waiting`, `implode`, `eclipse`, `burst`, `rebirth`, `metaball`, `mixed` or `stress` |
| `&t=12&freeze=1` | Holds a specific frame, for example for screenshots |
| `&ui=0` | Hides the control panel |
| `&q=0.75` | Quality level from 0 to 1 |
| `&rm=1` | Reduced motion |
| `&n=` and `&p=` | Number of stars and planets in the `stress` preset |

On a weak Intel UHD graphics chip the `stress` scene with 12 stars and 40 planets runs at about 56 frames per second at 1920×1080. The dashboard adapts the quality to the frame rate automatically.

### Project structure

| File | Contents |
| --- | --- |
| `server.py` | Broker with HTTP, WebSocket, validation, colour assignment and static files |
| `Dockerfile`, `compose.yaml` | Container image and its configuration |
| `setup.sh` | Installation as a systemd service |
| `web/js/net.js` | WebSocket connection with automatic reconnect |
| `web/js/world.js`, `layout.js`, `orbits.js`, `camera.js` | Simulation: layout, counter-clockwise rotation, Kepler orbits, states, supernova sequence |
| `web/js/scene.js` | Interface between simulation and renderer |
| `web/js/gfx/` | WebGL2 renderer with star fields, nebulae, black holes, lensing, metaballs, gamma-ray burst and bloom |
| `web/js/fallback-renderer.js` | Canvas rendering without WebGL2 |
| `web/js/hud.js` | Text layer with labels, key figures, legend and events |
| `web/js/demo.js` | Demo without a broker |
| `reporter/universe_reporter.py` | Reporter and Claude Code hooks for the development machines |
| `tools/simulate.py` | Test traffic |
| `docs/` | Demo video and preview for this README |

## License

[MIT](LICENSE)
