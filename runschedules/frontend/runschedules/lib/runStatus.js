// Run status helpers shared by the Schedules page, the history view and the
// core-page button. Pure functions: unit-tested in tests/runStatus.test.mjs.

export const RUN_ACTIVE_STATUSES = ["pending", "running"]
export const RUN_FINAL_STATUSES = ["done", "failed", "skipped"]

// Polling cadence for live run status (ms).
export const POLL_INTERVAL_MS = 2000
// Bounded polling: give up after ~1 hour so a forgotten tab never polls
// forever (the run itself keeps going server-side; the audit row is the
// authoritative record).
export const POLL_MAX_ITERATIONS = 1800

export function isActiveRun(status) {
	return RUN_ACTIVE_STATUSES.includes(status)
}

export function isFinalRun(status) {
	return RUN_FINAL_STATUSES.includes(status)
}

// Bootstrap text color class for a status chip.
export function statusChipClass(status) {
	switch (status) {
		case "pending":
			return "text-secondary"
		case "running":
			return "text-primary"
		case "done":
			return "text-success"
		case "failed":
			return "text-danger"
		case "skipped":
			return "text-warning"
		default:
			return "text-muted"
	}
}

// Seconds (float) -> "1.5 s" / "2 min 3 s" / "1 h 2 min". Null-safe.
export function formatDuration(seconds) {
	if (seconds === null || seconds === undefined || isNaN(seconds)) return ""
	const total = Math.round(Number(seconds))
	if (total < 60) return `${total} s`
	const minutes = Math.floor(total / 60)
	if (minutes < 60) return `${minutes} min ${total % 60} s`
	const hours = Math.floor(minutes / 60)
	return `${hours} h ${minutes % 60} min`
}

// The per-row live state shown next to a "Run now" button, derived from the
// actions list entry (lock + last run) and any locally tracked active run.
// Returns one of: "idle" | "locked" | "pending" | "running" | "done" |
// "failed" | "skipped".
export function rowRunState(action, activeRun) {
	if (activeRun && isActiveRun(activeRun.status)) return activeRun.status
	if (action?.locked) return "locked"
	const last = action?.last_run
	if (last && isFinalRun(last.status)) return last.status
	return "idle"
}

// Locale-aware timestamp rendering for ISO values from the API. Falls back
// to the raw string for unparseable values and to ISO for environments
// without Intl (review finding: raw ISO strings in the UI).
export function formatDate(value, locale) {
	if (value === null || value === undefined || value === "") return ""
	const date = new Date(value)
	if (isNaN(date.getTime())) return String(value)
	try {
		return date.toLocaleString(locale || undefined)
	} catch (e) {
		return date.toISOString()
	}
}
