#!/usr/bin/env bash
#
# install.sh — RunSchedules extension installer for OCS Inventory NG 3.x
#
# Installs (or upgrades) the RunSchedules extension into an existing OCS v3
# server: backend Django app + frontend console module, enrolled through the
# documented extension lifecycle (manage.py extensions install/enable).
#
# Conventions (shared with the ocs-winupdate-v3 installer, reduced scope):
#   - backend dir, console dir, python interpreter and env file are
#     auto-detected but overridable by flags or environment variables
#   - --dry-run shows the plan without changing anything
#   - re-running the script is an in-place upgrade (idempotent)
#   - never modifies anything outside the runschedules namespace
#     (extensions/runschedules/, public/extensions/runschedules/)
#   - restart ONLY via the explicit --restart-unit (ownership-verified);
#     no generic ocs* unit is ever selected, no process is killed by pattern
#
# Limits vs the ocs-winupdate-v3 installer (documented, deliberate):
#   - no pre-install snapshot / coordinated recovery; the extension owns two
#     tables (runschedules_runrequest, runschedules_runlock) whose schema is
#     additive-only so far, so an upgrade never rewrites existing data
#   - no writer fencing: migrations are additive (CREATE TABLE), safe to run
#     while the application serves reads
#
# Usage:
#   ./install.sh [options]
#
# Options:
#   --backend DIR      OCS backend root (contains manage.py)   [$OCS_BACKEND_DIR, auto]
#   --console DIR      console root (contains public/extensions/) [$OCS_CONSOLE_DIR, auto]
#   --python PATH      python interpreter of the OCS venv        [$OCS_PYTHON, auto]
#   --env-file FILE    environment file with the server's DB credentials,
#                      sourced before any manage.py call          [$OCS_ENV_FILE]
#   --no-frontend      skip deploying the console module
#   --restart-unit UNIT  restart exactly this systemd unit after install
#                      (verified to reference this backend; unattended-safe)
#   --yes              unattended run: never prompt             [$OCS_YES=1]
#   --dry-run          show what would be done, change nothing
#   -h | --help        this help
#
# Example (shared test rig):
#   ./install.sh --backend /opt/ocs-backend --python /opt/venv/bin/python \
#     --env-file /root/env.sh --restart-unit ocs-runserver

set -euo pipefail

EXT="runschedules"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_SRC="$SCRIPT_DIR/runschedules/backend/$EXT"
FRONTEND_SRC="$SCRIPT_DIR/runschedules/frontend/$EXT"

BACKEND_DIR="${OCS_BACKEND_DIR:-}"
CONSOLE_DIR="${OCS_CONSOLE_DIR:-}"
PYTHON_BIN="${OCS_PYTHON:-}"
ENV_FILE="${OCS_ENV_FILE:-}"
RESTART_UNIT=""
NO_FRONTEND=0
YES="${OCS_YES:-0}"
DRY_RUN=0

log()  { printf '[install] %s\n' "$*"; }
fail() { printf '[install] ERROR: %s\n' "$*" >&2; exit 1; }

usage() { sed -n '2,45p' "$0"; }

while [[ $# -gt 0 ]]; do
	case "$1" in
		--backend)       BACKEND_DIR="$2"; shift 2 ;;
		--console)       CONSOLE_DIR="$2"; shift 2 ;;
		--python)        PYTHON_BIN="$2"; shift 2 ;;
		--env-file)      ENV_FILE="$2"; shift 2 ;;
		--restart-unit)  RESTART_UNIT="$2"; shift 2 ;;
		--no-frontend)   NO_FRONTEND=1; shift ;;
		--yes)           YES=1; shift ;;
		--dry-run)       DRY_RUN=1; shift ;;
		-h|--help)       usage; exit 0 ;;
		*)               fail "unknown option: $1 (try --help)" ;;
	esac
done

# ---------------------------------------------------------------------------
# Detection
# ---------------------------------------------------------------------------

[[ -d "$BACKEND_SRC" ]] || fail "backend source not found: $BACKEND_SRC"
[[ -d "$FRONTEND_SRC" ]] || fail "frontend source not found: $FRONTEND_SRC"

if [[ -z "$BACKEND_DIR" ]]; then
	for cand in /opt/ocs-backend /usr/share/ocsinventory-backend "$HOME/ocs-backend"; do
		if [[ -f "$cand/manage.py" ]]; then BACKEND_DIR="$cand"; break; fi
	done
fi
[[ -n "$BACKEND_DIR" && -f "$BACKEND_DIR/manage.py" ]] \
	|| fail "backend dir not found (pass --backend DIR)"

if [[ -z "$PYTHON_BIN" ]]; then
	for cand in /opt/venv/bin/python "$BACKEND_DIR/venv/bin/python" "$(command -v python3)"; do
		if [[ -x "$cand" ]]; then PYTHON_BIN="$cand"; break; fi
	done
fi
[[ -x "$PYTHON_BIN" ]] || fail "python interpreter not found (pass --python PATH)"

if [[ -z "$CONSOLE_DIR" && "$NO_FRONTEND" -eq 0 ]]; then
	for cand in /opt/ocs-frontend /usr/share/ocsinventory-frontend "$BACKEND_DIR/../frontend"; do
		if [[ -d "$cand/public/extensions" ]]; then CONSOLE_DIR="$cand"; break; fi
	done
fi
if [[ "$NO_FRONTEND" -eq 0 ]]; then
	[[ -n "$CONSOLE_DIR" && -d "$CONSOLE_DIR/public/extensions" ]] \
		|| fail "console dir not found (pass --console DIR or --no-frontend)"
fi

# ---------------------------------------------------------------------------
# Plan
# ---------------------------------------------------------------------------

log "backend:  $BACKEND_DIR"
log "python:   $PYTHON_BIN"
log "env file: ${ENV_FILE:-<none>}"
if [[ "$NO_FRONTEND" -eq 0 ]]; then log "console:  $CONSOLE_DIR"; else log "console:  skipped (--no-frontend)"; fi
log "restart:  ${RESTART_UNIT:-<none>}"

if [[ "$DRY_RUN" -eq 1 ]]; then
	log "dry-run: would copy $BACKEND_SRC -> $BACKEND_DIR/extensions/$EXT"
	log "dry-run: would run: manage.py extensions install $EXT && manage.py extensions enable $EXT"
	if [[ "$NO_FRONTEND" -eq 0 ]]; then
		log "dry-run: would copy $FRONTEND_SRC -> $CONSOLE_DIR/public/extensions/$EXT"
	fi
	[[ -n "$RESTART_UNIT" ]] && log "dry-run: would restart unit $RESTART_UNIT"
	exit 0
fi

if [[ "$YES" != "1" ]]; then
	printf 'Proceed with the installation? [y/N] '
	read -r answer
	[[ "$answer" =~ ^[Yy]$ ]] || fail "aborted"
fi

# ---------------------------------------------------------------------------
# Backend deploy + enrollment (documented lifecycle, never hand-edited rows)
# ---------------------------------------------------------------------------

run_manage() {
	if [[ -n "$ENV_FILE" ]]; then
		# shellcheck disable=SC1090
		set -a; source "$ENV_FILE"; set +a
	fi
	(cd "$BACKEND_DIR" && "$PYTHON_BIN" manage.py "$@")
}

log "copying backend app -> $BACKEND_DIR/extensions/$EXT"
# Preserve the .installed marker across upgrades: settings.py only loads the
# app when the marker exists, while the core URLconf imports enabled
# extensions' urls.py unconditionally — deleting the marker on an ENABLED
# extension deadlocks every manage.py command (including 'extensions
# install' itself) behind a RuntimeError from the models import.
mkdir -p "$BACKEND_DIR/extensions/$EXT"
find "$BACKEND_DIR/extensions/$EXT" -mindepth 1 ! -name '.installed' -delete
cp -r "$BACKEND_SRC/." "$BACKEND_DIR/extensions/$EXT/"
find "$BACKEND_DIR/extensions/$EXT" -name '__pycache__' -type d -exec rm -rf {} + 2>/dev/null || true

log "enrolling extension (install + enable, runs migrations)"
run_manage extensions install "$EXT"
run_manage extensions enable "$EXT"

# ---------------------------------------------------------------------------
# Frontend deploy
# ---------------------------------------------------------------------------

if [[ "$NO_FRONTEND" -eq 0 ]]; then
	log "copying console module -> $CONSOLE_DIR/public/extensions/$EXT"
	rm -rf "${CONSOLE_DIR:?}/public/extensions/$EXT"
	mkdir -p "$CONSOLE_DIR/public/extensions"
	cp -r "$FRONTEND_SRC" "$CONSOLE_DIR/public/extensions/$EXT"
fi

# ---------------------------------------------------------------------------
# Restart (explicit unit only, ownership-verified)
# ---------------------------------------------------------------------------

if [[ -n "$RESTART_UNIT" ]]; then
	if command -v systemctl >/dev/null 2>&1; then
		if systemctl cat "$RESTART_UNIT" 2>/dev/null | grep -q "$BACKEND_DIR"; then
			log "restarting $RESTART_UNIT"
			systemctl restart "$RESTART_UNIT"
		else
			fail "unit $RESTART_UNIT does not verifiably reference $BACKEND_DIR; not restarting"
		fi
	else
		fail "systemctl unavailable; cannot verify $RESTART_UNIT; not restarting"
	fi
else
	log "no --restart-unit given: restart the application server manually to mount the new URL table"
fi

# ---------------------------------------------------------------------------
# Smoke check
# ---------------------------------------------------------------------------

log "running Django smoke check"
run_manage check >/dev/null && log "manage.py check: OK"

log "done. Grant the permissions runschedules.view_runrequest /"
log "runschedules.add_runrequest to the operator role, then open the"
log "console: menu 'Schedules' and Configuration -> General -> Automated"
log "actions (Run now buttons)."
log "Schedule the stale-lock cleanup, e.g. cron: */5 * * * * <python> $BACKEND_DIR/manage.py runschedules_cleanup"
