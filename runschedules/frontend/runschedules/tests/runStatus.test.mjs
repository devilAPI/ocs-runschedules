// Node tests for lib/runStatus.js: status classification, chip classes,
// duration formatting and the per-row run state derivation.
import test from "node:test"
import assert from "node:assert/strict"

import {
	formatDate,
	formatDuration,
	isActiveRun,
	isFinalRun,
	rowRunState,
	statusChipClass,
} from "../lib/runStatus.js"

test("active and final status classification", () => {
	assert.equal(isActiveRun("pending"), true)
	assert.equal(isActiveRun("running"), true)
	assert.equal(isActiveRun("done"), false)
	assert.equal(isFinalRun("done"), true)
	assert.equal(isFinalRun("failed"), true)
	assert.equal(isFinalRun("skipped"), true)
	assert.equal(isFinalRun("running"), false)
	assert.equal(isActiveRun(undefined), false)
})

test("statusChipClass maps every known status", () => {
	assert.equal(statusChipClass("pending"), "text-secondary")
	assert.equal(statusChipClass("running"), "text-primary")
	assert.equal(statusChipClass("done"), "text-success")
	assert.equal(statusChipClass("failed"), "text-danger")
	assert.equal(statusChipClass("skipped"), "text-warning")
	assert.equal(statusChipClass("bogus"), "text-muted")
})

test("formatDuration renders seconds, minutes and hours", () => {
	assert.equal(formatDuration(null), "")
	assert.equal(formatDuration(undefined), "")
	assert.equal(formatDuration(0), "0 s")
	assert.equal(formatDuration(1.4), "1 s")
	assert.equal(formatDuration(59.6), "1 min 0 s")
	assert.equal(formatDuration(65), "1 min 5 s")
	assert.equal(formatDuration(3600), "1 h 0 min")
	assert.equal(formatDuration(3725), "1 h 2 min")
})

test("rowRunState prefers the locally tracked active run", () => {
	const action = { locked: false, last_run: { status: "done" } }
	assert.equal(
		rowRunState(action, { status: "running" }),
		"running"
	)
	assert.equal(rowRunState(action, { status: "pending" }), "pending")
})

test("rowRunState falls back to lock then last run then idle", () => {
	assert.equal(rowRunState({ locked: true, last_run: null }, null), "locked")
	assert.equal(
		rowRunState({ locked: false, last_run: { status: "failed" } }, null),
		"failed"
	)
	assert.equal(
		rowRunState({ locked: false, last_run: { status: "running" } }, null),
		"idle"
	)
	assert.equal(rowRunState({ locked: false, last_run: null }, null), "idle")
	assert.equal(rowRunState(null, null), "idle")
})

test("formatDate renders locale dates and degrades safely", () => {
	assert.equal(formatDate(null), "")
	assert.equal(formatDate(""), "")
	// unparseable input passes through raw
	assert.equal(formatDate("not-a-date"), "not-a-date")
	// valid ISO renders as a localized string, not the raw ISO
	const out = formatDate("2026-12-29T08:29:46Z", "en")
	assert.ok(out.length > 0)
	assert.ok(!out.includes("T08:29:46Z"))
	// an explicit locale is honored without throwing
	assert.ok(formatDate("2026-12-29T08:29:46Z", "fr").length > 0)
	assert.ok(formatDate("2026-12-29T08:29:46Z", "de").length > 0)
})
