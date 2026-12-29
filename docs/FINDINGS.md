# FINDINGS — Phase 0 recon (ocs-runschedules)

Verified against the vendored OCS v3 sources on the dev host
(`~/ocs-test/build/OCSInventory-Server-Backend-Rework`,
`~/ocs-test/vendor/OCSInventory-Server-Frontend-Rework`) and the reference
extension `ocs-winupdate-v3` / `ocs-winget-v3` (pkgmgr). Where this file and
the handoff prompt disagree, this file wins.

## 1. Core automation semantics (backend)

- Scheduler model: `automation/scheduler/models.py` — `Scheduler(name,
  description, active, recurrence[hourly|daily|weekly|monthly], last_execution,
  hour, day_of_week, day_of_month, is_protected)`.
- Execution: `mgmt/management/commands/automation.py`.
  - `--force <name>` takes a **comma-separated** list, filters
    `Scheduler.objects.filter(name__in=force_tasks, active=True)` — **only
    ACTIVE tasks run when forced**. An inactive action silently does not run
    (a warning is logged). The extension mirrors this: the run endpoint
    rejects inactive actions with 400 instead of pretending to run them.
  - Task class is imported from `automation.tasks.<name>` via
    `module_loading.import_string`; the task instance's `execute()` runs
    in-process. Extension-provided tasks register themselves in that
    namespace at runtime (see winupdate `worker.py::register_task`).
  - Core writes `automation/history/History(scheduler, date, status, comment)`
    rows: status 0 = start, 1 = success, 2 = failure. `comment` is
    `CharField(max_length=255)` — truncated by the command.
  - On success core sets `Scheduler.last_execution = now` (rounded to the
    minute) and saves. **A forced run therefore postpones the next
    scheduled run** (interval check) — operators must be warned in the
    confirmation modal.
  - **Core has no locking / mutual exclusion.** Two concurrent
    `automation` processes can run the same task simultaneously. The
    extension-owned lock is therefore mandatory, not optional.
- Open API: `automation/scheduler` and `automation/history` are plain
  CRUD `OCSViewSet`s (`DefaultModelPermissions`). **There is no run/trigger
  action** — the extension must provide its own endpoint. Confirmed.

## 2. Extension system (backend)

- Extensions live in `extensions/<folder>/` with `extension.json`
  (`name`, `version`, `author`, `description`, `django_app`). The folder
  name is the Django app identity; `manage.py extensions install <folder>`
  writes an `.installed` marker, runs migrations, and registers the DB row;
  `enable` sets `enabled=True`.
- URL mounting (`ocsinventory_backend/urls.py`): for every **enabled**
  extension, `path("<django_app>/", include("extensions.<django_app>.urls"))`
  is appended. So endpoints are served at `/<django_app>/...` (e.g.
  `/runschedules/actions/`), **not** under `/api/`. URL-table changes
  require a runserver restart (two separate ssh calls on the rig).
- Custom paths must be registered **before** `path("", include(router.urls))`
  or the router detail route swallows them (pkgmgr/winupdate convention).
- Permissions: core uses `DefaultModelPermissions` (DjangoModelPermissions)
  with codenames `<app_label>.<view|add|change|delete>_<model>`. The console
  checks the same codenames via `hasPermission()` against the `myaccount`
  endpoint. Menu entries are permission-gated on these codenames; they must
  be granted to the role (rig: admin role) before the menu appears.

## 3. Frontend extension system (console)

- Loader: `src/extensions/loader.js` fetches
  `public/extensions/<ext>/plugin.js` with a classic `<script>` tag and calls
  `window.OCS_EXTENSIONS["<ext>"].register(api)`.
- Plugin API (`src/extensions/pluginApi.js`) exposes exactly:
  `addRoute`, `addMenuItem`, `addMenuChildItem`, `registerSlot`,
  `mergeI18n`, `hasPermissions`, `http`, `getComponent` (fixed map:
  Datatable, AppLayout, PageHeader, Alert, Loader), `importModule`,
  `withBase`. **No component-override, no route-replace, no router access.**
- Slots (`src/extensions/slotRegistry.js`) are only rendered by
  `src/pages/Detail/Detail.vue` and `src/pages/Inventory/Asset/Asset.vue`
  (asset detail page). **There is no slot on the core Automated actions
  page.**

## 4. Core-page "Run now" button — decision (handoff §4.2)

Core page: route `/configurations/automations` (name `Automation`),
`src/pages/Configuration/Automation/Automation.vue`, renders core
`Datatable` with `id="scheduler-datatable"`, data from
`GET automation/scheduler/`, per-row actions cell (`#cell(actions)`
template inside Datatable.vue) with history/edit/delete buttons.

- No supported slot/override mechanism exists on this page (see §3).
- `api.addRoute` cannot replace the core route: the plugin API does not
  expose the router, and Vue Router matches the first-registered route on
  equal score, so an "overlay at the same path" is unreliable and was
  rejected.
- **Decision: DOM mount (runtime injection), the documented fallback.**
  The extension's own `plugin.js` installs a `MutationObserver` that, only
  while the console route is `/configurations/automations`, injects a
  "Run now" button into each row's action toolbar of
  `#scheduler-datatable`. Rows are matched to scheduler names by fetching
  `automation/scheduler/` (same endpoint the core page uses) and reading
  the row's name cell. The button calls the same extension POST endpoint
  and shows the same live status chip. **No core file is modified** — the
  injection happens entirely from extension-owned JS at runtime.
- Limits (documented in README): the injection depends on core DOM
  structure (`#scheduler-datatable`, row/cell markup). A core update that
  changes the markup can break the button silently; the extension's own
  Schedules page is always available as the stable path. The observer
  fails closed: if the table or rows are not found, nothing is injected
  and nothing breaks.

## 5. Reference conventions reused (ocs-winupdate-v3 / pkgmgr)

- Repo layout: `<repo>/<ext>/backend/<ext>/` (Django app) and
  `<repo>/<ext>/frontend/<ext>/` (console module: `plugin.js`,
  `components/*.js`, `lib/*.js`, `locales/{en,fr,de}.json`, `tests/`).
- Owner-token + heartbeat claim for mutual exclusion (winupdate
  `worker.py`): create row with unique key → `IntegrityError` means
  contention; stale takeover via conditional update on `heartbeat <
  now - STALE`; owner-conditional release (never delete a stolen claim).
  `Scheduler.last_execution` is never used as a mutex.
- Version & updates card: backend settings view reports the version
  actually loaded by the server; console `lib/version.js` kept in step
  with `extension.json` by a test; `lib/updateCheck.js` checks the latest
  GitHub release, cached 1 h in localStorage, fails silently offline,
  manual "Check for updates" bypasses the cache; two failure-mode hints
  (backend reports nothing / console and backend differ); dismissible
  dashboard update notice.
- Frontend tests run with `node --test tests/` (no build step; ES modules
  loaded directly by the core loader).
- License: GPLv2 (copied from ocs-winupdate-v3).
- Migrations are generated **on the rig** (dev host has no DB env), then
  committed back into the repo.

## 6. Execution-path decision (handoff §3)

The extension does **not** call `call_command('automation')` inside the
web process. Instead:

1. `POST /runschedules/run/<action>/` validates the action (exists, active),
   enforces the global concurrency cap, acquires the extension lock
   (owner token) synchronously — a second simultaneous request gets 409 —
   and creates a `RunRequest` (status `pending`).
2. It spawns a **detached subprocess**:
   `<same python> manage.py runschedules_worker <run_id>`
   (`start_new_session=True`), so a run survives a runserver autoreload and
   does not hold a web worker thread.
3. The worker command re-validates the lock ownership, marks the run
   `running`, heartbeats the lock from a thread, and executes
   `call_command("automation", force=<action>, stdout=buf, stderr=buf)`
   with output captured to a bounded buffer; on completion it records
   status `done`/`failed`, exit code, duration and the output tail
   (last 64 KiB) on the `RunRequest`, then releases the lock
   owner-conditionally. Core still writes its own History rows and
   `last_execution` — core semantics stay authoritative.
4. `manage.py runschedules_cleanup` releases stale locks (heartbeat older
   than the threshold), marks their runs `failed` ("worker lost"), and
   optionally prunes old `RunRequest` rows past a retention age.

Rig note: at recon time the shared rig (192.168.122.50) was **down**
(`No route to host`); all findings above are from the vendored sources,
not from the live server. Rig verification is pending a host-side start.

## 7. Verification evidence (offline, dev host)

Phase 1–2 were verified against the vendored core checkout
(`~/ocs-test/build/OCSInventory-Server-Backend-Rework`) with the extension
copied into `extensions/runschedules/` (+ `.installed` marker) and
`settings_test` (in-memory sqlite), Django 6.1.4 in a scratch venv:

- `pytest extensions/runschedules -q` → **38 passed**, including
  `test_integration.py` which drives the **real** core
  `call_command("automation", force=...)` end to end (runtime-registered
  task, core History rows, `last_execution` update, audit row, lock
  release) and the failure-derivation path (task raises → core History
  status 2 → run marked failed).
- `manage.py makemigrations runschedules --check --dry-run` →
  "No changes detected" (the hand-written `0001_initial.py` matches the
  models exactly; still re-verify on the rig per convention).
- Frontend: `node --test tests/` → **50 passed** (version/manifest parity,
  locale parity en/fr/de, updater cache/force/offline, retry/gate
  semantics, run-status helpers, core-page DOM injection with a fake DOM,
  component-level run-now flow, page permission gate + update notice).
- `install.sh --dry-run` verified against a fake backend/console tree.

Not yet verified (requires the rig): extension enroll/enable on a live
server, migrations against PostgreSQL, the mounted URL table, pytest on
the rig DB, the console pages in a browser, and the core-page button
against the real core DOM.

## 8. Rig verification evidence (2026-12-29, rig back up)

Deployed commit 9bcf71f to the shared rig (192.168.122.50) per RIG-HOWTO:

- Backend copied to `/opt/ocs-backend/extensions/runschedules/`, enrolled
  via `manage.py extensions install runschedules --noinput --enable`
  (migration `runschedules.0001_initial` applied on PostgreSQL),
  `runschedules_setup` created the `runschedulesCleanup` Scheduler row.
  The shared runserver was down (rig had been restarted); started it per
  RIG.md — no other tenant was interrupted.
- `pytest extensions/runschedules -q` on the rig → **42 passed**
  (real PostgreSQL).
- Live API (knox token; see note below): `GET /runschedules/actions/`
  lists all 21 core + extension actions; `POST .../run/runschedulesCleanup/`
  → 202 → worker subprocess ran the real core command → run `done`,
  exit 0, captured output tail present; **core History rows (start +
  success) and `Scheduler.last_execution` written by core**. Live error
  paths: inactive action → 400, unknown action → 404, manually held lock
  → 409, no auth → 401.
- Frontend deployed to the dev-host vite root
  (`~/ocs-test/vendor/OCSInventory-Server-Frontend-Rework/public/extensions/runschedules/`;
  the console dev server runs on the dev host and talks to the rig API via
  `public/config/config.json`). Vite must run with the **default** base
  (`npm run dev -- --port 5173`): the router prepends `ocsreports` itself
  via `withBase()` — setting `VITE_BASE_PATH=/ocsreports/` double-prefixes.
- Playwright (headless chromium) against http://localhost:5173/ocsreports/
  (admin/adminpass): login OK, "Schedules" menu entry present, Schedules
  page renders all actions + the "ocs-runschedules — Version & updates"
  card (backend 1.0.0 / console 1.0.0, GitHub check failing silently
  pre-publish as designed), full run-now flow from the browser
  (confirm modal → live status → result panel "done"), history tab lists
  the run, and the **core Automated actions page shows injected "Run now"
  buttons in every visible row** (5/page = the core datatable page size).
  No console errors. Screenshots in /tmp/runschedules-shots/.
- Bug found and fixed during browser verification: menu icon
  "player-play" does not exist in the console icon set → changed to
  "play".

Rig state notes for the owner:
- The rig DB had been restored (users now `pkgviewer`/`admin`; all API
  tokens were gone). The core uses **knox** TokenAuthentication, not DRF
  authtoken. A new knox token for `admin` was created and written to
  `~/ocs-test/token.txt` (the old file was stale). A useless DRF authtoken
  created during diagnosis was deleted again.
- The extension is left installed + enabled on the rig, with its
  `runschedulesCleanup` scheduler row and a few audit rows from the
  verification runs (all inside the `runschedules` namespace).

## 9. Publication (2026-12-29)

- Public repo: https://github.com/devilAPI/ocs-runschedules (branch `main`,
  tag `v1.0.0` on commit d8c4662, GitHub release published with the
  capability-table notes).
- Post-publish updater verification (Playwright, fresh profile): the
  Version & updates card resolves this repo's latest release — automatic
  check on page load shows "Latest GitHub release: 1.0.0 / Up to date"
  (allow ~15 s in headless chromium for the sequential
  login → permissions → settings → GitHub chain; a too-short wait shows
  the silent "check failed" state), and the manual "Check for updates"
  button (cache-bypassing) shows the same plus the "View on GitHub" link.
- Console dev-server note: vite must run with the default base
  (`npm run dev -- --port 5173` from the vendored frontend); the router
  prepends `ocsreports` itself. The vite instance used for verification
  ran as a session background process on the dev host.

## 10. Post-release changes (toggle + UI fixes, verified on the rig)

- **Postpone-schedule toggle** (default OFF): the confirmation modal now
  carries a checkbox — "A successful run updates the core last_execution
  timestamp and therefore postpones the next scheduled run". Off (default)
  means the worker restores the previous `Scheduler.last_execution` after
  the run (conditional update, so a concurrent schedule change is never
  clobbered; audit detail notes "last_execution restored (schedule
  preserved)"); on keeps core behavior. New `RunRequest.postpone_schedule`
  field (migration 0002), POST body `postpone` (default false), exposed in
  the serializers. Verified live on the rig via Playwright: off →
  last_execution unchanged (08:31 → 08:31) with the restore noted in the
  audit detail; on → last_execution advanced (08:31 → 09:01). 44 backend +
  52 frontend tests pass (dev host and rig).
- **UI fixes**: Run-now buttons inject into the actions toolbar's inner
  no-wrap flex container (even placement on 2- and 3-icon rows, verified at
  80/100/125% zoom and narrow viewport); menu entry renamed "RunSchedules"
  with icon `clock-rotate-left` (menu icons must be in the core's
  registered icon set — `play` rendered nothing); "Native page" button in
  the Schedules card header routes to the core Automated actions page.
- **Deploy lesson (install.sh fixed)**: replacing an ENABLED extension
  folder with `rm -rf` deletes the `.installed` marker while the DB row
  stays enabled — the core URLconf then imports the extension's urls.py
  while the app is not in INSTALLED_APPS, and every manage.py command
  (including `extensions install` itself, which loads URLs) dies behind a
  RuntimeError from the models import. Recovery: recreate the empty
  `.installed` marker (exactly what `marker.touch()` does), then
  `manage.py migrate <app>` (argv contains "migrate", so the core skips
  URL loading), then restart the runserver if its autoreload crashed.
  install.sh now deletes folder contents except `.installed` instead of
  `rm -rf`.

## 11. Code-review fixes (whole-repo review, all verified)

A senior-review pass over the repo produced findings; all actionable ones
are fixed and verified (50 backend + 54 frontend tests, live rig checks):

1. `views.py` run POST: strict body validation — non-object JSON body → 400
   (was AttributeError/500); `postpone` must be a real JSON boolean (was
   `bool("false") == True`, silently inverting the toggle for API clients).
   Verified live: string postpone → 400, array body → 400.
2. `runner.py execute_run`: atomic run claim (`filter(pk, status="pending").
   update(status="running")`) — a second worker for the same run_id can no
   longer execute the task twice. Regression test included.
3. `runner.py`: `TailBuffer` replaces `io.StringIO` — capture memory is now
   bounded (keeps only the last N chars) instead of growing with the task's
   total output. Unit test included.
4. `views.py ActionsView`: latest-run-per-action via grouped `Max("id")`
   query with `defer("output_tail")` — no more 500-row cap (older actions'
   last runs were hidden) and no multi-MB row loads per request.
   Regression test with 600 newer runs included.
5. `runner.py _core_result`: result attribution now uses a History id mark
   captured before the run (`id__gt`) instead of `date__gte`; the residual
   limitation (a concurrent core cron run of the same action inside the
   window can still flip the derived result) is documented in the
   docstring — perfect attribution needs core changes.
6. `plugin.js`: core-page button labels, confirm text and error alerts are
   now translated from the locale files (active locale from the core's
   `localStorage 'locale'`, browser-language fallback, en last). New locale
   keys `core_page_confirm`, `error_start_failed` (en/fr/de). Verified live
   with the console in French: injected button reads "Exécuter".
7. `views.py RunActionView`: per-user throttle on the run POST
   (`RUNSCHEDULES_RUN_THROTTLE`, default 10/min). Verified live: rapid
   POSTs degrade 202 → 409 (lock) → 429 (throttle).
8. Nits fixed: cap check-then-act documented as best-effort in code;
   core-page observer now disconnects on `pagehide` (the returned stop()
   was never called); history/schedules timestamps render locale-formatted
   (`formatDate` in lib/runStatus.js) instead of raw ISO; README test
   counts updated.
9. Deliberately NOT changed: the coarse `add_runrequest` permission model
   (spec decision — destructive actions can be gated per-deployment via
   `RUNSCHEDULES_CONFIRM_ACTIONS`).

## §12 Core-page modal + recycled-row wrong-action fix (2026-12-29)

1. **Core-page button now opens the same confirmation modal as the plugin
   Schedules page** (requested): new `lib/corePageModal.js` builds the modal
   with plain DOM (extension JS cannot mount Vue components outside the
   console app tree) using the same bootstrap classes, i18n keys, postpone
   toggle (default OFF), typed confirmation for destructive actions, inline
   error display and POST contract `{confirm, postpone}` as the Vue modal in
   `components/RunschedSchedules.js`. `lib/corePageButton.js` was rewritten
   around it (context refresh on click, 409/429/403 error mapping identical
   to the plugin, live status polled into the button label, no stacked
   modals, observer disconnected on `pagehide`).
2. **BLOCKER found and fixed — wrong-action runs from recycled rows.** The
   core datatable reuses its `<tr>` elements positionally across pagination
   (verified live: the row showing `runschedulesCleanup` on page 5 is the
   same DOM node that showed `dynaGroups.DynaGroups` on page 1). Injected
   buttons survive inside recycled rows (Vue does not manage foreign
   children) and the idempotency marker made the rescan skip them, so the
   button kept its injection-time action-name closure: clicking "Run now" on
   page 5 executed the page-1 action in the same row position (this caused
   real wrong-action `dynaGroups.DynaGroups` runs during earlier
   verification). Fix, two layers in `lib/corePageButton.js`:
   - the click handler re-resolves the action name from the row's CURRENT
     content (`matchRowActionName` after a context refresh) and fails closed
     when nothing matches — a stale button can never trigger the wrong
     action;
   - `scanAndInject` records the action on the button
     (`data-runschedules-action`) and REPLACES any injected button whose
     recorded action no longer matches its row (also prevents status-label
     leakage across recycled rows).
   Additionally the MutationObserver is now installed before the initial
   context fetch, and an empty action list triggers a cooldown-bounded
   context retry, so a transient failure at page load no longer leaves the
   core page buttonless. Regression tests added (recycled-row replacement,
   click-time resolution, fail-closed); 60/60 frontend tests pass.
3. **Live verification** (Playwright against the rig, raw output): modal
   opens for the correct action on every visible row of page 5 and after
   navigating back to page 1; POST → 202, run created for the clicked action
   with `postpone_schedule=false`, button label → "✓"; held lock → 409, modal
   stays open with the inline error; French locale renders the translated
   modal naming the correct action. No stale locks left behind.

## §13 Suite unification (2026-12-29, STYLEGUIDE.md)

Aligned ocs-runschedules with the three-extension suite conventions
(ocs-winupdate-v3 / ocs-runschedules / ocs-pkgmgr), recorded in the new
shared `STYLEGUIDE.md`:

1. **Settings tab added** (suite convention: Dashboard → data → actions →
   Settings, Settings last). The "ocs-runschedules — Version & updates" card
   moved from "below all tabs" into the new Settings tab, next to a runner
   diagnostics card (winupdate-v3 two-card layout). Original handoff had
   placed the card at the bottom of the Schedules page; the suite
   unification prompt overrides this — recorded here and in STYLEGUIDE
   §9.
2. **Shared modules introduced** (vendored byte-identical across the suite,
   per-extension values in `lib/identity.js`): `lib/updateCheck.js`
   (logic unchanged, constants now from identity.js), new
   `lib/tabPermissions.js` (winupdate-v3 pattern, parameterized), new
   `components/VersionCard.js` (replaces RunschedVersionCard.js; same
   updater logic, i18n keys via the identity prefix). `lib/request.js` was
   already the winupdate-ported shared module.
3. **Tab permissions** now use the shared filterAuthorizedTabs /
   chooseActiveTab helpers; `?tab=` honored when authorized; all tabs
   require `runschedules_view_runrequest` (page gate unchanged).
4. **i18n**: `tab_settings` added en/fr/de with wording identical to
   winupdate/pkgmgr (Settings / Paramètres / Einstellungen).
5. **README**: added the "Extension suite" section cross-linking the other
   two repositories; card-location wording updated to the Settings tab.
6. Backend conventions verified already conformant (settings contract,
   permission classes, owner-token locks, throttle, bounded capture); the
   plain-paths URL table is an accepted variant per STYLEGUIDE §9 — no
   backend churn.
7. Version bumped 1.0.2 → 1.1.0 (minor, per unification prompt). Tests:
   68/68 frontend (8 new: tabPermissions + identity suites), 50/50 backend.

## §14 Worker liveness: silent boot failures made visible (2026-12-29)

User report: every manual run on their server ended with "worker lost
(stale lock cleaned up)". Root cause analysis of the failure class:

- The web process spawned the worker with stdout/stderr → DEVNULL and no
  liveness check. A worker that dies at boot (wrong interpreter under
  mod_wsgi, missing environment, import error) left the run pending with
  NO diagnostic anywhere; only the hourly cleanup command noticed the stale
  lock (300 s threshold) and marked it failed — up to ~65 minutes later,
  with a message that explained nothing.

Fixes (runner.py / views.py, tests in tests/test_worker_liveness.py):

1. **Worker log capture**: spawn_worker writes the subprocess stdout/stderr
   to `logs/runschedules-worker-<id>.log` (RUNSCHEDULES_WORKER_LOG_DIR,
   default `<BASE_DIR>/logs`, tempdir fallback) instead of DEVNULL.
2. **Boot handshake**: execute_run refreshes the lock heartbeat immediately
   at worker start, so a booted worker is distinguishable from one that
   never started.
3. **Fail-fast reaping**: `reap_dead_worker()` runs in the run detail and
   list endpoints (which the console polls every few seconds). A pending
   run whose heartbeat was never refreshed within
   RUNSCHEDULES_WORKER_BOOT_TIMEOUT (60 s) fails with "worker did not start
   within 60s; log: <crash tail>"; a running run with no heartbeat for
   RUNSCHEDULES_WORKER_LOST_SECONDS (60 s) fails with "worker lost". The
   lock is released so the action can be retried immediately. The hourly
   cleanup remains the backstop.
4. **RUNSCHEDULES_WORKER_PYTHON** setting overrides the worker interpreter
   for embedded web servers (mod_wsgi) where sys.executable is wrong.

Verified live on the rig: normal runs still complete; a synthetic dead
pending run fails on first GET with the log tail included and the lock
released. 61/61 backend tests pass (11 new). Ships in 1.1.0 (not yet
tagged at the time of this fix).

## §15 Spawn header for silent workers (2026-12-29)

User's server reported "worker did not start within 60s; no worker log
output": spawn succeeded (no 500) but the log had zero bytes — the worker
process produced no output at all (killed by signal, or hung before
Python started; Python always writes a traceback on error).

Fix: spawn_worker now writes a spawn header into the per-run log
(pid, interpreter, cwd, time) immediately after Popen, so even a silent
worker leaves evidence; reap_dead_worker's detail includes that header
(and distinguishes "log exists but is empty" from "no log file"). Verified
live on the rig: run 18 done, log header present. 62/62 backend tests.
