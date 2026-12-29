// Shared request helper: bounded retry for idempotent GET requests, plus a
// latest-request gate for abort/generation (race) protection.
//
// Ported from ocs-winupdate-v3 (lib/request.js), same semantics:
// - requestWithRetry retries ONLY transient failures (429, 5xx, network),
//   bounded, honoring Retry-After; never use it for non-idempotent requests
//   (the run trigger POST is NOT retried — a retry could start a second run).
// - LatestRequestGate aborts superseded requests and drops stale responses.

export const DEFAULT_RETRY_OPTIONS = {
	retries: 2, // bounded: at most 3 attempts total
	retry: true,
	baseDelayMs: 500,
	maxDelayMs: 10000,
	retryAfterCapMs: 10000,
}

function makeAbortError() {
	if (typeof DOMException === "function") {
		return new DOMException("The operation was aborted", "AbortError")
	}
	const err = new Error("The operation was aborted")
	err.name = "AbortError"
	return err
}

export function isAbortError(error) {
	return (
		error?.name === "AbortError" ||
		error?.name === "CanceledError" ||
		error?.code === "ERR_CANCELED"
	)
}

export function throwIfAborted(signal) {
	if (signal?.aborted) throw makeAbortError()
}

export function isRetryableError(error) {
	if (!error || isAbortError(error)) return false
	const status = error?.response?.status
	if (typeof status === "number") {
		return status === 429 || (status >= 500 && status <= 599)
	}
	return true
}

export function headerValue(headers, name) {
	if (!headers) return null
	if (typeof headers.get === "function") {
		const value = headers.get(name)
		return value === null || value === undefined ? null : value
	}
	const lower = name.toLowerCase()
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() === lower) return headers[key]
	}
	return null
}

export function parseRetryAfter(value, now = Date.now()) {
	if (value === null || value === undefined || value === "") return null
	const seconds = Number(value)
	if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
	const date = Date.parse(value)
	if (Number.isNaN(date)) return null
	return Math.max(0, date - now)
}

export function backoffDelay(attempt, { baseDelayMs, maxDelayMs }) {
	return Math.min(maxDelayMs, baseDelayMs * 2 ** attempt)
}

export function sleep(ms, signal) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(makeAbortError())
			return
		}
		const timer = setTimeout(() => {
			cleanup()
			resolve()
		}, ms)
		const onAbort = () => {
			clearTimeout(timer)
			cleanup()
			reject(makeAbortError())
		}
		function cleanup() {
			signal?.removeEventListener?.("abort", onAbort)
		}
		signal?.addEventListener?.("abort", onAbort)
	})
}

// GET with bounded retry. `http` is the shared axios client; `url` and
// `config` are passed to http.get (config may carry params and signal).
export async function requestWithRetry(http, url, config = {}, options = {}) {
	const opts = { ...DEFAULT_RETRY_OPTIONS, ...options }
	const sleepFn = opts.sleepFn ?? sleep
	const nowFn = opts.nowFn ?? Date.now
	const signal = config?.signal
	const attempts = opts.retry === false ? 1 : Math.max(1, opts.retries + 1)

	let lastError = null
	for (let attempt = 0; attempt < attempts; attempt++) {
		throwIfAborted(signal)
		try {
			return await http.get(url, { ...config, signal })
		} catch (error) {
			lastError = error
			if (signal?.aborted || isAbortError(error)) throw error
			const last = attempt + 1 >= attempts
			if (last || !isRetryableError(error)) throw error
			const retryAfter = parseRetryAfter(
				headerValue(error?.response?.headers, "retry-after"),
				nowFn()
			)
			const delay =
				retryAfter !== null
					? Math.min(retryAfter, opts.retryAfterCapMs)
					: backoffDelay(attempt, opts)
			await sleepFn(delay, signal) // rejects on abort
		}
	}
	throw lastError
}

// Abort/generation protection for components that issue overlapping
// requests (page changes, filter changes, navigation).
export class LatestRequestGate {
	constructor() {
		this.generation = 0
		this.controller = null
	}

	begin() {
		this.controller?.abort()
		const controller = new AbortController()
		this.generation += 1
		this.controller = controller
		return { signal: controller.signal, generation: this.generation }
	}

	isCurrent(token) {
		return !!token && token.generation === this.generation
	}

	finish(token) {
		if (!this.isCurrent(token)) return false
		this.controller = null
		return true
	}

	cancel() {
		this.controller?.abort()
		this.controller = null
		this.generation += 1
	}
}
