// Component-level tests for the Schedules tab run-now flow.
//
// The component's options object is exercised directly: methods are called
// with a hand-built context (fake `this`), the way Vue would call them, so
// the real component logic runs without a browser (winupdate convention).
//
// Covers: permission-gated button visibility, the confirmation modal state
// (typed confirmation for destructive actions), the POST (never retried),
// error mapping (409/429/403), and the bounded polling that moves a run from
// active to the result panel.
import test from "node:test"
import assert from "node:assert/strict"

import { createComponent } from "../components/RunschedSchedules.js"

function fakeApi(overrides = {}) {
	return {
		getComponent: () => ({}),
		importModule: async () => ({ createComponent: async () => ({}) }),
		hasPermissions: () => true,
		http: {
			get: async () => ({ data: { results: [] } }),
			post: async () => ({ data: { id: 1, status: "pending" } }),
		},
		...overrides,
	}
}

async function makeCtx(api, overrides = {}) {
	const options = await createComponent(api)
	const ctx = {
		...options.data(),
		$t: (k, params) => (params ? `${k} ${JSON.stringify(params)}` : k),
	}
	for (const [name, fn] of Object.entries(options.methods || {})) {
		ctx[name] = fn.bind(ctx)
	}
	// computeds as getters, the way Vue exposes them on the instance
	for (const [name, fn] of Object.entries(options.computed || {})) {
		Object.defineProperty(ctx, name, {
			get: () => fn.call(ctx),
			configurable: true,
		})
	}
	Object.assign(ctx, overrides)
	// created() wires the gate and permission flag
	ctx.gate = { begin: () => ({}), isCurrent: () => true, finish: () => true, cancel: () => {} }
	ctx.pollTimers = {}
	ctx.canRun = api.hasPermissions(["runschedules_add_runrequest"])
	return { ctx, options }
}

const ACTION = {
	name: "purgeAgentLog",
	description: "purge",
	active: true,
	recurrence: "daily",
	last_execution: null,
	locked: false,
	last_run: null,
}

test("run buttons require the add permission", async () => {
	const api = fakeApi({ hasPermissions: () => false })
	const { ctx } = await makeCtx(api)
	assert.equal(ctx.canRun, false)
	const api2 = fakeApi({ hasPermissions: () => true })
	const { ctx: ctx2 } = await makeCtx(api2)
	assert.equal(ctx2.canRun, true)
})

test("confirmation modal state and typed-confirm validation", async () => {
	const { ctx, options } = await makeCtx(fakeApi())
	ctx.confirmActions = ["purgeAgentLog"]

	ctx.openConfirm(ACTION)
	assert.equal(ctx.showConfirm, true)
	assert.equal(ctx.confirmAction.name, "purgeAgentLog")

	// destructive action: empty input is invalid, exact name is valid
	assert.equal(options.computed.confirmValid.call(ctx), false)
	ctx.confirmInput = "purgeAgentLog"
	assert.equal(options.computed.confirmValid.call(ctx), true)
	ctx.confirmInput = "wrong"
	assert.equal(options.computed.confirmValid.call(ctx), false)

	// non-destructive action: no typing required
	ctx.confirmActions = []
	ctx.confirmInput = ""
	assert.equal(options.computed.confirmValid.call(ctx), true)

	ctx.closeConfirm()
	assert.equal(ctx.showConfirm, false)
	assert.equal(ctx.confirmAction, null)
})

test("confirmRun posts once (never retried) and tracks the active run", async () => {
	const posts = []
	const api = fakeApi({
		http: {
			get: async () => ({ data: { results: [] } }),
			post: async (url, body) => {
				posts.push({ url, body })
				return { data: { id: 77, status: "pending", action_name: "purgeAgentLog" } }
			},
		},
	})
	const { ctx } = await makeCtx(api)
	// stub the poller: we assert scheduling, not the timer itself
	let polled = null
	ctx.pollRun = (name, id) => {
		polled = { name, id }
	}

	ctx.openConfirm(ACTION)
	await ctx.confirmRun()

	assert.equal(posts.length, 1)
	assert.equal(posts[0].url, "runschedules/run/purgeAgentLog/")
	assert.deepEqual(posts[0].body, { confirm: "purgeAgentLog", postpone: false })
	assert.equal(ctx.showConfirm, false)
	assert.equal(ctx.activeRuns.purgeAgentLog.id, 77)
	assert.deepEqual(polled, { name: "purgeAgentLog", id: 77 })
})

test("postpone toggle defaults off, resets on open, and is sent when on", async () => {
	const posts = []
	const api = fakeApi({
		http: {
			get: async () => ({ data: { results: [] } }),
			post: async (url, body) => {
				posts.push(body)
				return { data: { id: 78, status: "pending" } }
			},
		},
	})
	const { ctx } = await makeCtx(api)
	ctx.pollRun = () => {}

	// default off
	ctx.openConfirm(ACTION)
	assert.equal(ctx.postponeSchedule, false)
	ctx.postponeSchedule = true
	ctx.closeConfirm()
	// reopening resets to off
	ctx.openConfirm(ACTION)
	assert.equal(ctx.postponeSchedule, false)

	// opt in: the flag is sent to the backend
	ctx.postponeSchedule = true
	await ctx.confirmRun()
	assert.deepEqual(posts[0], { confirm: "purgeAgentLog", postpone: true })
})

test("confirmRun maps 409/429/403 to operator-facing errors", async () => {
	for (const [status, key] of [
		[409, "runschedules.error_already_running"],
		[429, "runschedules.error_concurrency_cap"],
		[403, "runschedules.error_forbidden"],
	]) {
		const api = fakeApi({
			http: {
				get: async () => ({ data: {} }),
				post: async () => {
					const err = new Error("x")
					err.response = { status, data: { detail: "d" } }
					throw err
				},
			},
		})
		const { ctx } = await makeCtx(api)
		ctx.openConfirm(ACTION)
		await ctx.confirmRun()
		assert.equal(ctx.confirmError, key, `status ${status}`)
		assert.equal(ctx.showConfirm, true) // modal stays open on error
		assert.equal(ctx.confirmBusy, false)
	}
})

test("pollRun moves a finished run to the result panel and reloads", async () => {
	const api = fakeApi({
		http: {
			get: async (url) => {
				if (url === "runschedules/runs/5/") {
					return {
						data: {
							id: 5,
							status: "done",
							action_name: "purgeAgentLog",
							duration_seconds: 1.5,
							exit_code: 0,
							output_tail: "log line",
						},
					}
				}
				return { data: { results: [] } }
			},
			post: async () => ({ data: {} }),
		},
	})
	const { ctx } = await makeCtx(api)
	let reloaded = 0
	ctx.load = async () => {
		reloaded += 1
	}
	ctx.activeRuns.purgeAgentLog = { id: 5, status: "running" }

	// capture the scheduled callback instead of waiting 2s
	const realSetTimeout = global.setTimeout
	let scheduled = null
	global.setTimeout = (fn) => {
		scheduled = fn
		return 1
	}
	try {
		ctx.pollRun("purgeAgentLog", 5)
		assert.ok(scheduled, "poll scheduled")
		await scheduled()
	} finally {
		global.setTimeout = realSetTimeout
	}

	assert.equal(ctx.resultRun.status, "done")
	assert.equal(ctx.resultRun.output_tail, "log line")
	assert.equal(ctx.activeRuns.purgeAgentLog, undefined)
	assert.equal(reloaded, 1)
})

test("rowState reflects lock, active run and last run", async () => {
	const { ctx } = await makeCtx(fakeApi())
	assert.equal(ctx.rowState({ ...ACTION }), "idle")
	assert.equal(ctx.rowState({ ...ACTION, locked: true }), "locked")
	ctx.activeRuns.purgeAgentLog = { id: 1, status: "running" }
	assert.equal(ctx.rowState({ ...ACTION }), "running")
	delete ctx.activeRuns.purgeAgentLog
	assert.equal(
		ctx.rowState({ ...ACTION, last_run: { status: "failed" } }),
		"failed"
	)
})

test("goToNativePage routes to the core Automated actions page", async () => {
	const { ctx } = await makeCtx(fakeApi())
	const pushed = []
	ctx.$router = { push: (path) => pushed.push(path) }
	ctx.goToNativePage()
	assert.deepEqual(pushed, ["/configurations/automations"])
})
