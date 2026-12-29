# OCS v3 Extension Suite — Shared Style Guide

Shared conventions for the three native OCS Inventory v3 extensions:

- **ocs-winupdate-v3** — Windows Update inventory + on-demand actions
- **ocs-runschedules** — manual run of automated actions (schedules)
- **ocs-pkgmgr** — package manager inventory, deployment and update management

This file is intended to exist **byte-identical in all three repositories**.
Any change to a shared convention must be applied to all three repos in the
same change set. Decisions are recorded in the "Decisions" section; where the
three implementations diverged, the decision names the adopted pattern.

---

## 1. Platform rules (OCS core wins)

- Native v3 extensions only: Django + DRF `backend/`, Vue `frontend/`,
  PostgreSQL. **Never modify OCS core.** Each extension installs, enables and
  removes independently.
- Register pages, menu entries and asset tabs through the official extension
  frontend mechanisms (`plugin.js` → `api.addRoute`, `api.addMenuItem`,
  asset-tab registration). No parallel UI shells, no side navigation, no
  external CDNs, no per-extension styling islands.
- Reuse the console's own components (`PageHeader`, `Alert`, `Loader`,
  table/modal primitives) via `api.getComponent(...)`.
- Data lives against core models (assets, scheduler entries, deployment
  objects) with documented FK patterns; no extension-owned clones of core
  entities.
- Scheduled work goes through core automated actions and the `automation`
  management command; machine execution goes through the core deployment
  engine with namespaced packages.
- Permissions: core profile/permission system on every route and endpoint;
  no extension-local user or role concepts. The UI permission gate is a
  convenience only — the backend re-validates everything.

## 2. Repository layout

```
<extension>/
├─ backend/<app>/            Django app (models, views, urls, serializers,
│  ├─ management/commands/   migrations, tests, extension.json)
│  └─ tests/
├─ frontend/<app>/
│  ├─ plugin.js              extension entry (routes, menu, i18n merge)
│  ├─ components/            Vue components (one page shell + tab components)
│  ├─ lib/                   shared + extension-specific modules
│  ├─ locales/               en.json, fr.json, de.json
│  └─ tests/                 node:test suites (*.test.mjs)
├─ install.sh                failsafe installer
├─ README.md                 suite skeleton (section 8)
├─ STYLEGUIDE.md             this file (identical in all three repos)
└─ LICENSE
```

## 3. Shared modules (vendored byte-identical)

The following frontend files are **identical copies** in all three
extensions. They contain no extension-specific values:

| File | Purpose |
|---|---|
| `frontend/<app>/lib/request.js` | bounded retry for idempotent GETs, `LatestRequestGate` abort/generation protection |
| `frontend/<app>/lib/updateCheck.js` | latest-release check: 1 h cache, silent offline failure, force bypass |
| `frontend/<app>/lib/tabPermissions.js` | `filterAuthorizedTabs` / `chooseActiveTab` |
| `frontend/<app>/components/VersionCard.js` | the "Version & updates" card (section 5) |

Extension-specific values live in **`lib/identity.js`** (the only file that
differs between the shared-module consumers):

```js
export const EXTENSION_NAME = "ocs-<name>"
export const I18N_PREFIX = "<app>"              // locale top-level key
export const SETTINGS_ENDPOINT = "<app>/settings/"
export const GITHUB_REPO_URL = "https://github.com/devilAPI/ocs-<name>"
export const LATEST_RELEASE_API = "https://api.github.com/repos/devilAPI/ocs-<name>/releases/latest"
export const UPDATE_CACHE_KEY = "<app>_latest_release"
export const UPDATE_DISMISS_KEY_PREFIX = "<app>_update_dismissed_"
```

`lib/version.js` (`CONSOLE_VERSION`) is per-extension by value and **must
match `backend/<app>/extension.json`** — enforced by
`tests/version.test.mjs` in every repo.

## 4. Page layout and tabs

- One page shell per extension (`<Prefix>Page.js`): `PageHeader`, permission
  gate, tab bar (`nav nav-tabs`), tab components.
- **Tab order convention: Dashboard → data tables → actions/jobs →
  Settings.** Settings is always last.
- Every extension page has a **Settings tab** hosting the Version & updates
  card plus an extension-specific diagnostics card (winupdate-v3 two-card
  layout is the reference).
- Per-tab permissions via `lib/tabPermissions.js`: each tab declares the
  backend permissions it needs; unauthorized tabs are filtered out and the
  first authorized tab activates. A requested `?tab=` is honored when
  authorized. The localStorage permission cache fast path requires the page
  permission; on a cache miss the page re-checks the authoritative
  `myaccount/` endpoint.
- Fail-closed UI: missing permission → clean "no permission" alert; missing
  DOM/data → render nothing, break nothing.

## 5. Version & updates card (shared contract)

- Title: **"<plugin name> — Version & updates"** (localized), e.g.
  "ocs-runschedules — Version & updates". The card lives in the Settings tab.
- Shows: backend version actually loaded (core extension registry, via
  `GET <app>/settings/` → `{ installed_version, ... }`), console bundle
  version (`lib/version.js`), latest GitHub release.
- Updater logic (in shared `lib/updateCheck.js` + `components/VersionCard.js`):
  latest-release check **cached one hour**, **fails silently offline**,
  "Check for updates" button **bypasses the cache**, and the two
  failure-mode hints: *backend reports nothing* (server not restarted after
  deploy) and *console and backend differ* (half-finished deployment).
- Required locale keys under the extension's i18n prefix (identical key
  names in all three extensions): `version_title`, `version_installed`,
  `version_backend_hint`, `version_unknown`, `version_console`,
  `version_latest`, `version_checking`, `version_check_failed`,
  `version_check_now`, `version_backend_missing`, `version_mismatch`,
  `update_available`, `version_up_to_date`, `view_on_github`, `link_repo`,
  `link_releases`, `tab_settings`.
- The dismissible update notice on the page uses
  `UPDATE_DISMISS_KEY_PREFIX + version` in localStorage, so a new release
  shows the notice again while "dismiss" stays dismissed per version.

## 6. Backend conventions

- URL namespacing: the core mounts each extension under its own prefix;
  endpoints are called as `<app>/<resource>/` from the console. Custom action
  paths must be registered **before** any router include (a router detail
  route would otherwise swallow them). Plain paths without a router are an
  accepted alternative when the URL table is small (runschedules).
- `GET <app>/settings/` returns at least `{ installed_version, ... }` — the
  shared VersionCard depends on this contract.
- Serializers/views: DRF `APIView`/viewsets with explicit permission classes
  on every endpoint; scoped authorization (operator actions audited with
  who/when/what).
- Workers/locking: owner-token + heartbeat claims on extension-owned tables;
  **never use core `Scheduler.last_execution` as a mutex**. Stale-lock
  cleanup via a management command registered as a core automated action.
- Bounded batches, keyset pagination for large listings, streaming CSV
  exports with formula protection (prefix `'` on `= + - @` leading cells).
- Management commands follow `python3 manage.py <app>_<command>` naming.
- Audit logging of operator actions (who, when, what, outcome).

## 7. Localization

- `locales/en.json`, `fr.json`, `de.json` — complete in all three; a test
  asserts key parity across locales.
- Key naming: `<app>.<snake_case_key>`; tab labels `tab_<key>`; shared
  strings use identical wording everywhere (e.g. Settings / Paramètres /
  Einstellungen; "Check for updates").
- The active console locale is read from the core's `localStorage 'locale'`
  with browser-language fallback, then English.

## 8. README skeleton

Same skeleton and tone in all three repos (factual, hardening-first, no
marketing fluff):

1. Title + one-line description + version badge
2. *Why*
3. Capability table
4. Architecture ASCII diagram
5. Installation
6. Usage
7. Production hardening bullets
8. **Extension suite** section naming and linking the other two extensions
9. Localization
10. License
11. GitHub releases link

## 9. Decisions (record of cross-suite agreements)

- **Baseline**: ocs-pkgmgr is the design baseline in intent; where its code
  does not yet define a pattern, the winupdate-v3 implementation wins unless
  objectively worse.
- **Version card title** includes the plugin name ("<plugin name> — Version
  & updates") in all three extensions.
- **Settings tab**: every extension page ends with a Settings tab holding
  the Version & updates card + a diagnostics card (winupdate-v3 layout).
  ocs-runschedules previously rendered the card below all tabs; moved to the
  Settings tab for suite consistency (recorded 2026-12-29).
- **Router vs plain paths**: both accepted; custom paths always precede a
  router include. No forced migration of working URL tables.
- **Shared modules** (section 3) are vendored byte-identical; per-extension
  differences live in `lib/identity.js`, `lib/version.js` and locales.
- **Core-page DOM injection** (runschedules "Run now" button on the core
  Automated actions page) remains an extension-specific mechanism, documented
  in that repo's `docs/FINDINGS.md`; it is not a suite-shared pattern.
