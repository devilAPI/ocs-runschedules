// Node tests for lib/request.js: bounded retry semantics and the
// latest-request gate. Ported from ocs-winupdate-v3.
import test from "node:test"
import assert from "node:assert/strict"

import {
	isRetryableError,
	LatestRequestGate,
	parseRetryAfter,
	requestWithRetry,
} from "../lib/request.js"

function httpReturning(statuses) {
	const calls = []
	return {
		calls,
		get: async (url, config) => {
			calls.push({ url, config })
			const status = statuses[Math.min(calls.length - 1, statuses.length - 1)]
			if (status >= 200 && status < 300) return { data: { ok: true } }
			const err = new Error(`HTTP ${status}`)
			err.response = { status, headers: {} }
			throw err
		},
	}
}

const fastSleep = async () => {}

test("retries transient 5xx then succeeds", async () => {
	const http = httpReturning([500, 502, 200])
	const res = await requestWithRetry(http, "x/", {}, { sleepFn: fastSleep })
	assert.equal(res.data.ok, true)
	assert.equal(http.calls.length, 3)
})

test("does not retry definitive 4xx", async () => {
	const http = httpReturning([400, 200])
	await assert.rejects(
		requestWithRetry(http, "x/", {}, { sleepFn: fastSleep })
	)
	assert.equal(http.calls.length, 1)
})

test("retry is bounded", async () => {
	const http = httpReturning([500])
	await assert.rejects(
		requestWithRetry(http, "x/", {}, { sleepFn: fastSleep, retries: 2 })
	)
	assert.equal(http.calls.length, 3) // 1 + 2 retries, never more
})

test("retry:false performs exactly one attempt", async () => {
	const http = httpReturning([500, 200])
	await assert.rejects(
		requestWithRetry(http, "x/", {}, { sleepFn: fastSleep, retry: false })
	)
	assert.equal(http.calls.length, 1)
})

test("isRetryableError classifies statuses", () => {
	assert.equal(isRetryableError({ response: { status: 429 } }), true)
	assert.equal(isRetryableError({ response: { status: 500 } }), true)
	assert.equal(isRetryableError({ response: { status: 404 } }), false)
	assert.equal(isRetryableError(new Error("network")), true)
	assert.equal(isRetryableError({ name: "AbortError" }), false)
	assert.equal(isRetryableError(null), false)
})

test("parseRetryAfter handles seconds and HTTP dates", () => {
	assert.equal(parseRetryAfter("5"), 5000)
	assert.equal(parseRetryAfter(""), null)
	assert.equal(parseRetryAfter(null), null)
	const date = new Date(Date.now() + 10000).toUTCString()
	const parsed = parseRetryAfter(date)
	assert.ok(parsed !== null && parsed > 0 && parsed <= 10000)
})

test("LatestRequestGate drops stale tokens", () => {
	const gate = new LatestRequestGate()
	const first = gate.begin()
	const second = gate.begin()
	assert.equal(gate.isCurrent(first), false)
	assert.equal(gate.isCurrent(second), true)
	assert.equal(gate.finish(first), false)
	assert.equal(gate.finish(second), true)
	// finish clears the in-flight controller; the generation (and thus
	// isCurrent) is only invalidated by the next begin() or cancel()
	assert.equal(gate.controller, null)
	const third = gate.begin()
	assert.equal(gate.isCurrent(second), false)
	assert.equal(gate.isCurrent(third), true)
})

test("LatestRequestGate.cancel invalidates everything", () => {
	const gate = new LatestRequestGate()
	const token = gate.begin()
	gate.cancel()
	assert.equal(gate.isCurrent(token), false)
})

test("aborted signal rejects before the first attempt", async () => {
	const controller = new AbortController()
	controller.abort()
	const http = httpReturning([200])
	await assert.rejects(
		requestWithRetry(
			http,
			"x/",
			{ signal: controller.signal },
			{ sleepFn: fastSleep }
		),
		(e) => e.name === "AbortError"
	)
	assert.equal(http.calls.length, 0)
})
