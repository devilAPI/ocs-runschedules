<div align="center">

# ocs-runschedules

**Manual run of automated actions for [OCS Inventory NG 3.x](https://www.ocsinventory-ng.org)**

Trigger any automated action (schedule) — core tasks and extension-provided
ones — immediately from the web console, with locking, a full audit trail and
captured output, as a native Django + DRF + Vue extension, without core
modifications.

[![OCS Inventory 3.x](https://img.shields.io/badge/OCS%20Inventory-3.x-blueviolet)](https://github.com/OCSInventory-NG/OCSInventory-Server-Backend-Rework)
[![Version](https://img.shields.io/badge/version-1.1.2-blue)](#releases)
[![License: GPLv2](https://img.shields.io/badge/license-GPLv2-green)](LICENSE)
[![Backend](https://img.shields.io/badge/backend-Django%20%2B%20DRF-092e20)](https://www.django.com/)
[![Frontend](https://img.shields.io/badge/frontend-Vue%203-42b883)](https://vuejs.org/)
[![Tests](https://img.shields.io/badge/tests-50%20backend%20%2B%2054%20frontend-brightgreen)](#testing)

*Django + DRF backend · Vue 3 console module · zero core modifications*

</div>

---

## Why

OCS Inventory v3 runs its automated actions (inventory rules, purges,
dictionary updates, extension tasks such as Proxmox inventory or winupdate
ingest) through a system cron/systemd job executing
`python3 manage.py automation`. A one-time manual run is possible from the
server CLI — `python3 manage.py automation --force <action_name>` — but that
means SSH-ing into the server, with no audit trail of who ran what and no
guard against two runs overlapping.

This extension exposes exactly that documented force-run in the console,
safely: a permission-gated endpoint, an extension-owned lock with heartbeat,
a detached worker that drives the **core** `automation` command (core
semantics — history rows, `last_execution` — stay authoritative), and a full
audit trail with the captured output.

| Capability | Details |
|---|---|
| Run now from console | Every action visible in Configuration → General → Automated actions can be triggered from the extension's **Schedules** page |
| Core-page button | A **Run now** button on the original core Automated actions page, injected at runtime (no core file modified; see [Limits](#compatibility-and-limits)). It opens the **same confirmation modal** as the Schedules page (recurrence/overlap warnings, postpone toggle default off, typed confirmation for destructive actions, inline errors) and shows live status in the button label |
| Live status | pending → running → done/failed chips, bounded polling, result panel with duration, exit code and captured output tail |
| Execution history | Filterable audit list (action, status, user) with a detail drawer showing the captured stdout/stderr tail |
| Audit trail | Every run records who, when, which action, duration, exit code, result and output tail — including runs triggered via API tokens |
| Concurrency safety | One concurrent run per action (owner-token + heartbeat lock, never core `Scheduler.last_execution` as a mutex), a configurable global concurrency cap, stale-lock cleanup command |
| Destructive-action guard | Optional type-the-action-name confirmation per action (`RUNSCHEDULES_CONFIRM_ACTIONS`) |
| Version & updates card | "ocs-runschedules — Version & updates" in the **Settings tab** (suite convention): backend version actually loaded, console bundle version, latest GitHub release (1 h cache, silent offline), Check-for-updates button, failure-mode hints; plus a dismissible update notice |
| Localization | English, French and German |

## Architecture

```text
┌────────────────────────── ocs-runschedules extension ──────────────────────────┐
│ backend/ (Django app, mounted at /runschedules/)                               │
│  ├─ Models: RunRequest (audit), RunLock (owner-token + heartbeat)              │
│  ├─ DRF: POST run/<action>/  (force-run, permission-gated, locked)             │
│  ├─ DRF: GET actions/ · runs/ · runs/<id>/ · settings/                        │
│  └─ Worker: detached subprocess `manage.py runschedules_worker <id>`           │
│      drives the CORE `automation --force <action>` command, captures           │
│      output, derives done/failed from the core History rows                    │
├─────────────────────────────────────────────────────────────────────────────────┤
│ frontend/ (Vue module)                                                          │
│  ├─ Schedules page: all actions, Run now + confirmation, live status,          │
│  │  history drawer, Settings tab with the Version & updates card               │
│  ├─ Runtime DOM mount of Run now buttons on the CORE Automated actions page    │
│  └─ Dismissible update notice                                                   │
└─────────────────────────────────────────────────────────────────────────────────┘
        ▲ DRF (token/session auth, permission-gated)   ▼ manage.py automation --force <name>
┌────────────────────────── OCS v3 core (unmodified) ─────────────────────────────┐
│ Scheduler entries · automation management command · History · Vue console       │
└──────────────────────────────────────────────────────────────────────────────────┘
```

1. `POST /runschedules/run/<action>/` validates the action (exists, **active** —
   core `--force` only runs active tasks), enforces the global concurrency cap,
   acquires the extension lock synchronously (a simultaneous second request
   gets **409**), and creates a `RunRequest` (status `pending`).
2. It spawns a **detached subprocess** `manage.py runschedules_worker <run_id>`
   (`start_new_session`), so a run survives a runserver autoreload and holds no
   web worker thread.
3. The worker heartbeats the lock, executes
   `call_command("automation", force=<action>)` with stdout/stderr captured,
   and derives the outcome from the **core History rows** written during the
   run — the core command exits 0 even when a task fails, so the exit code
   alone cannot decide done/failed.
4. Core writes its own History rows and updates `Scheduler.last_execution`;
   the extension records status, exit code, duration and the output tail
   (last 64 KiB) on the `RunRequest`, then releases the lock
   owner-conditionally.
5. `manage.py runschedules_cleanup` (schedule it from cron) releases stale
   locks, marks their runs failed ("worker lost"), and optionally prunes old
   audit rows.

## Production hardening

- **Core semantics stay authoritative**: the extension never reimplements the
  scheduler; it invokes the documented `automation --force <name>` path and
  reads the core History rows to decide the outcome.
- **Mutual exclusion**: owner-token + heartbeat claim per action
  (`RunLock`), stale takeover only after the heartbeat threshold
  (default 300 s), owner-conditional release — a stolen/expired claim is
  never deleted. Core `Scheduler.last_execution` is never used as a mutex.
- **No double-trigger**: the run POST is never retried client-side (a retry
  could start a second run); the lock is acquired synchronously in the web
  process, so two simultaneous requests serialize as 202 + 409.
- **Bounded everything**: global concurrency cap (default 3, settings
  overridable; best-effort under races — the per-action lock is the hard
  guarantee), bounded pagination on history (max 200/page, offset cap),
  output capture bounded in memory *and* storage (tail-keeping buffer,
  default 64 KiB), polling bounded to ~1 h per run in the console, bounded
  retries on idempotent GETs only, and a per-user rate limit on the run
  POST (default 10/min).
- **Permissions server-side**: reading requires
  `runschedules.view_runrequest`, triggering requires
  `runschedules.add_runrequest` (core `DefaultModelPermissions` codenames);
  the console only hides what the backend would refuse anyway. The
  settings/version endpoint is readable by any authenticated user and exposes
  no inventory data.
- **Inactive actions are refused** (400) instead of accepted-and-ignored,
  mirroring core `--force` semantics.
- **Confirmation guard**: the modal warns that the run bypasses the
  recurrence and may overlap the normal cron job; destructive actions can
  require typing the action name. A **"postpone the next scheduled run"
  toggle (default off)** controls what happens to the core
  `last_execution` timestamp: off (default) means the worker restores the
  previous value after the run so the regular schedule is preserved (the
  restore is conditional, so a concurrent schedule update is never
  clobbered, and the audit row notes the restore); on keeps the core
  behavior and postpones the next scheduled run.
- **Crash safety**: a crashed worker leaves a lock that goes stale; the
  cleanup command releases it and marks the run failed, so the audit trail
  never shows a forever-running row. A run survives a runserver restart
  (detached worker).
- **Fail-closed frontend**: permission gate with authoritative `myaccount`
  recheck on cache miss, request abort/generation handling, locale loading
  with one bounded retry, and a core-page button injection that injects
  nothing when the expected DOM is absent.
- **Version & updates card** (Settings tab, titled
  "ocs-runschedules — Version & updates"): backend version actually loaded
  (core extension registry), console bundle version (`lib/version.js`, kept
  in step with `extension.json` by a test), latest GitHub release cached one
  hour and failing silently offline, a **Check for updates** button bypassing
  the cache, and the two failure-mode hints — *backend reports nothing*
  (files updated, server not restarted) and *console and backend differ*
  (half-finished deployment). A dismissible update notice (per-version
  dismissal) links straight to the new release.

## Installation

### Installer (recommended)

```bash
./install.sh --backend /opt/ocs-backend \
             --python /opt/venv/bin/python \
             --env-file /root/env.sh \
             --console /opt/ocs-frontend \
             --restart-unit ocs-runserver
```

A failsafe installer in the style of the ocs-pkgmgr installer:

- **Discovery preflight** — backend, Python (preferring the interpreter in the
  running server's command line), `EXTENSIONS_DIR` (from the live Django
  settings, with a database-reachability hard gate) and the console's
  `public/extensions` folder are *discovered*, not assumed; ambiguous
  discovery aborts and demands explicit `--backend`/`--console` instead of
  silently picking the first match.
- **Backup + rollback** — any existing installation (backend and frontend,
  tracked independently) is backed up next to the extensions dir and
  *preserved* after success; on failure the backups are restored (or the
  freshly copied files removed plus a best-effort non-erasing unenroll) and
  the exact state is reported. The database is never rolled back — the
  enrollment output that ran is printed instead.
- **Atomic copy** — via a staging dir on the same filesystem, with the
  runtime `.installed` marker preserved across upgrades.
- **Documented lifecycle** — `extensions install` (fresh) or
  `apply-migrations` (upgrade), `enable`, then `runschedules_setup`
  (idempotent `runschedulesCleanup` scheduler row).
- **Smoke checks before claiming success** — Django system check, serializer
  *instantiation* with field construction, and route reversing for every
  named route.
- **Uninstall** — `--uninstall` disables the extension-owned
  `runschedulesCleanup` scheduler row (exact name), unenrolls and removes
  the folders; data tables are kept unless `--erase-data` is given.

`--dry-run` shows the plan; re-running is an in-place upgrade; restarts only
ever touch units verifiably belonging to this backend. Exit codes:
0 ok · 1 preflight/validation failure · 2 install failure (after rollback) ·
3 cancelled. It never touches anything outside the `runschedules` namespace.

### Manual installation

```bash
# 1. backend app
cp -r runschedules/backend/runschedules /opt/ocs-backend/extensions/
# 2. enroll + migrate (source the server env first)
source /root/env.sh && cd /opt/ocs-backend
/opt/venv/bin/python manage.py extensions install runschedules
/opt/venv/bin/python manage.py extensions enable runschedules
# 3. restart the application server to mount the /runschedules/ URL table
# 4. console module
cp -r runschedules/frontend/runschedules <console-root>/public/extensions/
```

Then grant the permissions `runschedules.view_runrequest` (see the page) and
`runschedules.add_runrequest` (trigger runs) to the operator role, and
schedule the stale-lock cleanup, e.g.:

```cron
*/5 * * * * cd /opt/ocs-backend && /opt/venv/bin/python manage.py runschedules_cleanup
```

### Configuration (Django settings, all optional)

| Setting | Default | Meaning |
|---|---|---|
| `RUNSCHEDULES_MAX_CONCURRENT` | `3` | Global cap on pending+running manual runs (429 when reached) |
| `RUNSCHEDULES_LOCK_STALE_SECONDS` | `300` | Heartbeat age after which a lock is considered abandoned |
| `RUNSCHEDULES_HEARTBEAT_SECONDS` | `15` | Lock heartbeat interval during a run |
| `RUNSCHEDULES_OUTPUT_TAIL_BYTES` | `65536` | Captured output kept per run (tail) |
| `RUNSCHEDULES_CONFIRM_ACTIONS` | `[]` | Action names requiring typed confirmation |
| `RUNSCHEDULES_RUN_THROTTLE` | `10/min` | Per-user rate limit on the run POST (DRF rate format); blocks trigger floods |
| `RUNSCHEDULES_WORKER_PYTHON` | `sys.executable` | Interpreter for the worker subprocess. **Set this when the web process runs embedded (e.g. mod_wsgi)** where `sys.executable` is not the project's python — a wrong interpreter kills the worker at boot |
| `RUNSCHEDULES_WORKER_LOG_DIR` | `<BASE_DIR>/logs` (tempdir fallback) | Per-run worker stdout/stderr logs (`runschedules-worker-<id>.log`); the crash tail is shown in the run detail when a worker dies |
| `RUNSCHEDULES_WORKER_BOOT_TIMEOUT` | `60` | Seconds a pending run waits for the worker's boot handshake before the status endpoint fails it fast ("worker did not start") |
| `RUNSCHEDULES_WORKER_LOST_SECONDS` | `60` | Missed-heartbeat window after which a running worker counts as dead (live workers heartbeat every 15 s) |
| run POST body `postpone` | `false` | Per-run opt-in to updating core `last_execution` (postponing the next scheduled run); default off preserves the schedule. Must be a JSON boolean — strings are rejected with 400 |

## Usage

- **Schedules page** (menu entry *RunSchedules*): all automated actions with
  status, recurrence, last core execution and last manual run. *Run now* opens
  a confirmation modal; on confirm the run starts and the row chip goes live
  (pending → running → done/failed). The result panel shows duration, exit
  code, detail and the captured output tail. A **Native page** button in the
  card header jumps to the core Automated actions page.
- **Core page** (Configuration → General → Automated actions): a *Run now*
  button appears per row (runtime injection, see Limits), with the same
  endpoint and live status in the button label.
- **History tab**: every manual run with filters (action, status, user) and a
  detail drawer including the captured output.
- **API** (token auth, same permissions): `GET /runschedules/actions/`,
  `POST /runschedules/run/<action>/` (body `{"confirm": "<action>"}` when the
  action requires typed confirmation), `GET /runschedules/runs/` (filters:
  `action`, `status`, `user`; `limit`/`offset`), `GET /runschedules/runs/<id>/`,
  `GET /runschedules/settings/`.

## Testing

```bash
# frontend (no build step, from runschedules/frontend/runschedules)
node --test tests/        # 54 tests

# backend (against an OCS v3 backend checkout with the extension copied into
# extensions/runschedules/ and marked .installed; settings_test uses sqlite)
SECRET_KEY=test python -m pytest extensions/runschedules -q   # 50 tests
```

The backend suite includes an end-to-end test that registers a runtime
automation task and drives the **real** core `automation --force` command
through the extension worker, asserting the task executed, core History rows
and `last_execution` were written, and the audit row reflects the outcome.

## Troubleshooting

If every manual run fails with `worker did not start within 60s; no
worker log output` or `worker lost (stale lock cleaned up)`, the worker
subprocess is dying at boot. Run:

```bash
manage.py runschedules_doctor
```

It prints the resolved worker interpreter, `manage.py`, the log dir and
its writability, DB connectivity, lock/heartbeat settings, the registry
version, and a self-test of the interpreter — one pasteable report.

The classic cause is **Apache/mod_wsgi**: inside the web server
`sys.executable` is the *server* binary (`/usr/sbin/apache2`), not python,
so the spawned worker died at exec with zero output. The extension now
detects this and falls back to the first `python3` on PATH; pin the exact
interpreter instead with:

```python
RUNSCHEDULES_WORKER_PYTHON = "/path/to/venv/bin/python"
```

If the fallback interpreter lacks the project's dependencies, the worker
log (`logs/runschedules-worker-<id>.log`) shows the `ImportError`, and
the run detail surfaces its tail. Doctor also flags an unwritable log
dir — point `RUNSCHEDULES_WORKER_LOG_DIR` somewhere writable when
`<BASE_DIR>/logs` is not.

## Compatibility and limits

- OCS Inventory **3.x** (Django + DRF + Vue console). No v2 (Perl/PHP) plugin
  system; no core modifications of any kind.
- **Core-page button**: the v3 console exposes no extension slot on the core
  Automated actions page and the plugin API cannot override routes or
  components (verified in `docs/FINDINGS.md`). The button is therefore
  injected by a **runtime DOM mount** from extension-owned JS, into the
  actions toolbar's inner no-wrap flex container so it stays inline and
  evenly placed on every row (any icon count) and at any zoom/scaling. It
  depends on core DOM structure (`#scheduler-datatable`, row markup,
  `.btn-toolbar > div.d-flex.flex-nowrap`); a core update that changes that
  markup can break the button **silently** — the extension's own Schedules
  page is the stable path. The injection fails closed: missing
  table/rows/targets inject nothing and break nothing. Because the core
  datatable **recycles its row elements across pagination**, the button
  re-resolves the action name from the row's current content at click time
  (and a rescan replaces any button whose recorded action no longer matches
  its row), so a button can never trigger the action of a previous page.
  Menu icons must be
  part of the core's registered icon set (`src/main.js library.add`) or they
  render nothing.
- Forced runs only execute **active** actions (core semantics); inactive
  actions are refused with 400.
- A successful forced run updates core `last_execution` and therefore
  **postpones the next scheduled run** — unless the operator leaves the
  modal's postpone toggle **off** (the default), in which case the worker
  restores the previous `last_execution` and the schedule is preserved.
- Core itself has **no locking**: without this extension (or external
  fencing), two cron-triggered runs can overlap. The extension lock covers
  runs triggered through it; a cron job firing at the same moment is not
  fenced out (the modal warns about the overlap).
- The installer backs up files and restores them on failure, but never
  rolls back the database (migrations are additive; the enrollment output
  that ran is printed for inspection).

## Extension suite

ocs-runschedules is part of a suite of three native OCS Inventory v3
extensions that share one design system, one Settings/Version & updates
experience and one backend convention set (see [STYLEGUIDE.md](STYLEGUIDE.md)):

- [ocs-winupdate-v3](https://github.com/devilAPI/ocs-winupdate-v3) — Windows
  Update inventory + on-demand actions (the reference extension)
- [ocs-pkgmgr](https://github.com/devilAPI/ocs-pkgmgr) — package manager
  inventory, deployment and update management (design baseline)
- **ocs-runschedules** (this repository) — manual run of automated actions

## Releases

Published under [devilAPI/ocs-runschedules](https://github.com/devilAPI/ocs-runschedules).
The Version & updates card and the update notice check this repository's
latest release (cached one hour, silent when offline).

## Project layout

```text
runschedules/
├─ backend/runschedules/          Django app (models, views, runner, commands, tests)
│  ├─ extension.json              manifest (name, version, django_app)
│  ├─ models.py                   RunRequest (audit) + RunLock (owner-token claim)
│  ├─ runner.py                   locking, worker spawn, execution, result derivation
│  ├─ views.py / urls.py          DRF endpoints, mounted at /runschedules/
│  └─ management/commands/        runschedules_worker, runschedules_cleanup
├─ frontend/runschedules/         Vue console module (plugin.js, components, lib, locales)
docs/FINDINGS.md                  Phase 0 recon: verified platform mechanics and decisions
install.sh                        installer (see Installation)
LICENSE                           GPLv2 (same as ocs-winupdate-v3)
```

## Credits

Conventions, updater logic and hardening patterns ported from
[devilAPI/ocs-winupdate-v3](https://github.com/devilAPI/ocs-winupdate-v3)
(same extension family). Built against the official OCS Inventory v3
extension system.

## License

GPLv2, see [LICENSE](LICENSE) — same license as ocs-winupdate-v3.
