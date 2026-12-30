# HANDOFF — ocs-runschedules (OCS Inventory v3 extension)

Written 2026-12 (see `git log` for exact date). Read `AGENTS.md` first, then
`docs/FINDINGS.md` and `STYLEGUIDE.md`. This file is the session-to-session
state transfer: what is done, what is broken, what is undecided.

---

## 1. Where the repo stands

- Path: `/home/felix/Dokumente/GitHub/ocs-runschedules`, branch `main`
- Remote: https://github.com/devilAPI/ocs-runschedules.git (public, `gh` authed as **devilAPI**)
- HEAD: `2709d0a` — "fix: carry log diagnostics in the cleanup backstop message too (1.1.2)"
- Working tree: clean, everything pushed
- Version currently in code: **1.1.2** (`runschedules/backend/runschedules/extension.json`
  and `runschedules/frontend/runschedules/lib/version.js`, kept in step by
  `tests/version.test.mjs`)
- GitHub releases/tags: **v1.0.0, v1.0.1, v1.0.2** exist. **v1.1.0 / v1.1.1 / v1.1.2
  are NOT tagged** — three unreleased versions are sitting on `main`.
- GitHub topics set: automation, django, django-rest-framework, extension, inventory,
  ocs-inventory, ocs-inventory-ng, scheduler, systems-management, vue

Layout: `runschedules/backend/runschedules/` (Django app), `runschedules/frontend/runschedules/`
(Vue console module), `docs/FINDINGS.md` (§1–§15), `STYLEGUIDE.md`, `install.sh`, `README.md`.

---

## 2. Completed work (all merged & pushed)

| Version | Content |
|---|---|
| 1.0.0 | Initial extension: Schedules page, Run now + confirmation modal, lock/heartbeat, history, Version & updates card, core-page DOM-mounted Run-now button, en/fr/de |
| 1.0.1 | Failsafe `install.sh` (ocs-pkgmgr style, dry-run capable) |
| 1.0.2 | **Blocker fix**: core datatable recycles `<tr>` nodes across pagination, so injected Run-now buttons kept stale action closures (clicking a page-5 row ran the page-1 action). Fixed by resolving the action name **at click time** from the row's current content (fail-closed) + `data-runschedules-action` attribute & stale-button replacement in `scanAndInject`; observer installed before the first context fetch; cooldown-bounded context retry. Also: core-page button now opens the *same* `lib/corePageModal.js` modal as the plugin page |
| 1.1.0 | Suite unification: new **Settings tab** (last tab) with Version & updates card + runner diagnostics; byte-identical shared modules `lib/identity.js`, `lib/updateCheck.js`, `lib/tabPermissions.js`, `components/VersionCard.js`; rewritten `RunschedPage.js` (3 tabs, per-tab permissions, `?tab=` honoured); locale key `tab_settings`; README "Extension suite" section; new `STYLEGUIDE.md` |
| 1.1.1 | Worker **liveness diagnostics**: `spawn_worker` logs stdout/stderr to `logs/runschedules-worker-<runid>.log` and writes a spawn header (pid, interpreter, cwd, time); `reap_dead_worker()` fails a run fast (boot timeout 60 s / lost-heartbeat 60 s), releases the lock, and `_dead_worker_detail()` returns reason + log tail / "exists but is empty" / "no log file at <path>" |
| 1.1.2 | Same diagnostics now also appear in the hourly `cleanup_stale_locks` backstop message (previously it only said "worker lost (stale lock cleaned up)") |

Tests at handoff: **backend 63/63 pass**, **frontend 68/68 pass**
(`node --test tests/*.test.mjs`, incl. the 11 new `test_worker_liveness.py` cases).

---

## 3. OPEN PROBLEM — the user's own server fails every manual run

This is the live task. The user runs an OCS 3.0.0 instance that is **not** the shared
rig, and every "Run now" ends in a failed run. Their reports in order:

1. `worker lost (stale lock cleaned up)` (repeatedly, several actions)
2. `worker did not start within 60s; no worker log output` — that exact wording only
   exists in build `52832ab`+, so at that moment their server was already on ≥1.1.1
3. Latest paste: *Run #7: pkgmgrInventoryIngest, Requested by fs, 12/29/2026 3:39:06 PM,
   Status failed, Detail: `worker lost (stale lock cleaned up)`, No captured output for
   this run.*

**Critical reading of (3):** `worker lost (stale lock cleaned up)` is produced by the
**hourly cleanup backstop**, which exists in *every* version — including 1.0.x. So that
message alone proves nothing about which build the server runs. In 1.1.2 the same code
path appends the log path + spawn header, so if their server were on 1.1.2 the detail
text would be longer.

### What is already established

- The spawn call itself works: no HTTP 500, a run row and lock row are created, the
  process is launched, and the run is later reaped — i.e. the endpoint, DB, lock and
  reaper are fine.
- The worker log file is empty / absent → the child process produced **no output at
  all**, and never reached Python's first line (the spawn header is written by the
  parent, but `execute_run`'s boot handshake never refreshed the heartbeat).
- Therefore the child was either killed immediately by a signal, or it never started
  as a Python interpreter.

### Prime suspects (in order)

1. **Wrong interpreter under a WSGI server.** `sys.executable` inside Apache/mod_wsgi is
   `/usr/sbin/apache2`, not Python, so `[sys.executable, "-m", "django", ...]` exits
   instantly with no output. Fix without code change:
   `RUNSCHEDULES_WORKER_PYTHON = "/path/to/venv/bin/python"` in the Django settings.
   `worker_python()` in `runner.py` already honours it (added in 1.1.1).
2. **Process-group / signal kill** by mod_wsgi (worker belongs to the Apache process
   group), systemd `KillMode=control-group`, or the service manager reaping children.
   Fix: `RUNSCHEDULES_WORKER_DETACH`-style double-fork or moving the worker to a
   systemd unit / timer.
3. **Permissions/SELinux** on `BASE_DIR/logs` (log dir not writable → spawn output lost)
   or an SELinux denial on `subprocess` from the web process.
4. **OOM-kill** or a memory-limited cgroup.
5. **Very large `--force` action times** are *not* the cause: the failure is at boot,
   not during execution.

### Questions asked of the user — still unanswered after three asks

1. **Backend version** shown in *Settings → "ocs-runschedules — Version & updates"*
   (must read 1.1.2 after update + restart). Cheap, decisive.
2. `ls -la <ocs-backend>/logs/ | grep runschedules` and
   `cat <ocs-backend>/logs/runschedules-worker-7.log` (a missing file is also an answer).
3. How the OCS backend is served (**Apache/mod_wsgi? gunicorn? systemd? Docker?**) and
   which Python interpreter the project actually uses.

### Next step if the user replies

| Evidence | Action |
|---|---|
| log contains `interpreter=/usr/sbin/apache2` or similar | tell them to set `RUNSCHEDULES_WORKER_PYTHON`; document in README troubleshooting |
| log missing entirely but version is 1.1.2 | log dir not writable → check `RUNSCHEDULES_WORKER_LOG_DIR`, permissions, SELinux (`ls -Z`) |
| log empty, correct interpreter | process killed at exec → SELinux audit (`ausearch -m avc`), OOM (`dmesg`), or mod_wsgi process group; implement detach |
| version < 1.1.2 | stop diagnosing, update + restart first |

### Next step if the user never replies

Implement `runschedules_doctor` (`manage.py runschedules_doctor`), printing in one run:
`sys.executable` / `worker_python()` result, `BASE_DIR`, log dir existence + writability,
DB connectivity, current extension registry version, heartbeat/cleanup settings, and a
self-test `subprocess.run([worker_python(), "-c", "print('ok')"])` with captured
output. Ship it as the single command the user pastes back. This is the highest-value
work remaining and does not depend on them.

---

## 4. Pending decisions (need the user, do not guess)

1. **Which unreleased versions to tag?** Recommend a single release **v1.1.2** covering
   1.1.0–1.1.2 (Settings tab, shared modules, liveness diagnostics), leaving 1.1.0/1.1.1
   untagged. Asked twice, never answered. Do not tag without an answer — publication is
   authorised, but *which* version is a product decision.
2. **Sibling topic spellings** differ across the suite (`ocsinventory-ng`/`vue3` on
   siblings vs `ocs-inventory-ng`/`vue` here). User offered to normalise; no answer.
3. **Suite coordination** (three agents, one style guide):
   - other repos: ocs-winupdate-v3 = `~/Dokumente/GitHub/ocs-winupdate-v3`;
     pkgmgr = `~/Dokumente/GitHub/ocs-winget-v3` (remote devilAPI/ocs-pkgmgr, branch `master`)
   - both must adopt `STYLEGUIDE.md` and vendor the shared modules **byte-identically**
   - known divergences to flag to them: winupdate's card title lacks the plugin name;
     winupdate's `tabPermissions` hardcodes permissions per extension; pkgmgr has no
     `lib/request.js` / `tabPermissions.js`; pkgmgr still carries winget-only leftovers
     (e.g. URL name `winget-repo-rollout`).

---

## 5. Shared test rig (other tenants + a human are active — be careful)

- SSH `root@192.168.122.50`; backend `/opt/ocs-backend`, venv `/opt/venv`; **always
  `source /root/env.sh` first**. API `http://192.168.122.50:8000`, knox token in
  `~/ocs-test/token.txt`. Rig rules: `~/ocs-test/RIG.md`, `~/ocs-test/RIG-HOWTO.md`.
- Console: vite dev server on the dev host, port **5173**, from
  `~/ocs-test/vendor/OCSInventory-Server-Frontend-Rework` (router basename `ocsreports`);
  login `admin/adminpass`; locale via `localStorage 'locale'`.
- Deploy frontend to `.../public/extensions/runschedules/` with an **atomic staged `mv`**
  — never `rm -rf` the live directory.
- Deploy backend:
  ```bash
  tar czf /tmp/runschedules.tgz -C runschedules/backend runschedules
  scp /tmp/runschedules.tgz root@192.168.122.50:/tmp/
  ssh root@192.168.122.50 'source /root/env.sh && cd /opt/ocs-backend/extensions && \
    find runschedules -mindepth 1 ! -name ".installed" -delete && tar xzf /tmp/runschedules.tgz -C .'
  ```
  Then bump the registry row via `manage.py shell` (`extension.Extension`, `django_app="runschedules"`).
  **Restart runserver in two separate ssh calls** (the start call times out but the
  server comes up); verify with `curl`. Restart only when the URL table changed.
- Rig is currently **1.1.2**, healthy; manual runs complete in seconds.

### Verification commands

```bash
# frontend
cd runschedules/frontend/runschedules && node --test tests/*.test.mjs
# backend (dev host, vendored core checkout + touch .installed)
SECRET_KEY=testsecret /tmp/ocs-venv/bin/python -m pytest extensions/runschedules -q
# backend (on the rig)
ssh root@192.168.122.50 'source /root/env.sh && cd /opt/ocs-backend && /opt/venv/bin/python -m pytest extensions/runschedules -q'
```

---

## 6. Conventions that will bite you if ignored

- Never modify OCS core. Stay inside `runschedules` / `runschedules_*` namespaces.
- Never use core `Scheduler.last_execution` as a mutex — extension-owned lock + heartbeat.
- Migrations are generated **on the rig** and committed back; verify hand-written ones
  with `makemigrations --check --dry-run`.
- The run POST is **never retried client-side** (a retry can start a second run); only
  idempotent GETs use `requestWithRetry`.
- Core `automation --force` only executes **active** tasks; the endpoint mirrors that
  with a 400.
- `lib/version.js` must equal `backend/.../extension.json` (test-enforced).
- Commit trailer, always:
  ```
  Generated by Mistral Vibe.
  Co-Authored-By: Mistral Vibe <vibe@mistral.ai>
  ```
  author via `git -c user.name="Mistral Vibe" -c user.email="vibe@mistral.ai" commit`.
- Subagent policy from the original brief: at most one at a time, and never delegate
  the force-run execution path, the locking, the permission model, or the core-page
  injection decision.

---

## 7. Acceptance criteria status

| # | Criterion | Status |
|---|---|---|
| 1 | Installs/enables on clean 3.0.0, zero core mods, migrations run, menu entry appears | ✅ (rig) |
| 2 | Every action triggerable from the console and actually executes | ✅ on the rig; ❌ on the **user's** server (§3 open problem) |
| 3 | Run-now on the core Automated actions page with live status | ✅ DOM-mount mechanism, documented in FINDINGS §4 |
| 4 | Concurrent requests serialised; crashed run leaves no permanent lock | ✅ (tests + reaper) |
| 5 | History shows user, timestamp, duration, exit code, captured output | ✅ (output capture empty on the user's broken server — symptom of §3, not of 5) |
| 6 | Version & updates card at the bottom of the Schedules page | ✅ now in the Settings tab (unified suite layout) |
| 7 | Endpoints permission-gated; en/fr/de complete; README in winupdate style | ✅ |
| 8 | Public repo with tag + release | v1.0.x done; **v1.1.x pending decision** |
