// Node tests for lib/corePageButton.js — the runtime DOM mount that adds
// "Run now" buttons to the CORE Automated actions page. The button now
// opens the same confirmation modal as the plugin Schedules page
// (lib/corePageModal.js) instead of a browser confirm().
//
// A minimal fake DOM (no browser, no jsdom) implements exactly the APIs the
// modules use: querySelector(All) for the handful of selectors involved,
// createElement, appendChild, remove, addEventListener, textContent,
// setAttribute, className, value/checked for inputs.
import test from "node:test"
import assert from "node:assert/strict"

import {
	findInjectionTarget,
	injectButtonIntoRow,
	installCorePageButton,
	isCoreAutomationRoute,
	matchRowActionName,
	pollRunUntilFinal,
	scanAndInject,
} from "../lib/corePageButton.js"
import {
	CANCEL_CLASS,
	CONFIRM_INPUT_ID,
	ERROR_CLASS,
	MODAL_CLASS,
	POSTPONE_ID,
	SUBMIT_CLASS,
} from "../lib/corePageModal.js"

// ---------------------------------------------------------------------------
// Minimal fake DOM
// ---------------------------------------------------------------------------

class El {
	constructor(tag) {
		this.tagName = String(tag).toUpperCase()
		this.children = []
		this.attributes = {}
		this.listeners = {}
		this.textContent = ""
		this.className = ""
		this.parentNode = null
		this.isConnected = true
		this.disabled = false
		this.type = ""
		this.style = {}
		this.value = ""
		this.checked = false
		this.id = ""
	}

	appendChild(child) {
		child.parentNode = this
		this.children.push(child)
		return child
	}

	remove() {
		if (this.parentNode) {
			const i = this.parentNode.children.indexOf(this)
			if (i >= 0) this.parentNode.children.splice(i, 1)
			this.parentNode = null
		}
		this.isConnected = false
	}

	createElement(tag) {
		return new El(tag)
	}

	setAttribute(key, value) {
		this.attributes[key] = String(value)
		if (key === "id") this.id = String(value)
	}

	getAttribute(key) {
		return key in this.attributes ? this.attributes[key] : null
	}

	addEventListener(type, fn) {
		;(this.listeners[type] ||= []).push(fn)
	}

	dispatch(type, event = {}) {
		for (const fn of this.listeners[type] || []) {
			fn({ preventDefault() {}, stopPropagation() {}, ...event })
		}
	}

	click() {
		this.dispatch("click")
	}

	setValue(v) {
		this.value = v
		this.dispatch("input")
	}

	_walk(out) {
		out.push(this)
		for (const child of this.children) child._walk(out)
		return out
	}

	_queryAll(selector) {
		const all = this._walk([])
		if (selector === "tbody tr") {
			return all.filter(
				(e) =>
					e.tagName === "TR" &&
					(() => {
						let p = e.parentNode
						while (p) {
							if (p.tagName === "TBODY") return true
							p = p.parentNode
						}
						return false
					})()
			)
		}
		if (selector.startsWith("#")) {
			const id = selector.slice(1)
			return all.filter((e) => e.id === id || e.attributes.id === id)
		}
		if (selector.startsWith("[")) {
			const attr = selector.slice(1, -1)
			return all.filter((e) => attr in e.attributes)
		}
		if (selector.startsWith(".")) {
			// compound class selector: .a.b
			const classes = selector.slice(1).split(".")
			return all.filter((e) => {
				const have = String(e.className || "").split(/\s+/)
				return classes.every((c) => have.includes(c))
			})
		}
		// compound selector: tag.class1.class2 (classes optional)
		const match = selector.match(/^([a-zA-Z]*)((?:\.[\w-]+)*)$/)
		if (match) {
			const tag = match[1] ? match[1].toUpperCase() : null
			const classes = match[2] ? match[2].split(".").filter(Boolean) : []
			return all.filter((e) => {
				if (tag && e.tagName !== tag) return false
				const have = String(e.className || "").split(/\s+/)
				return classes.every((c) => have.includes(c))
			})
		}
		return []
	}

	querySelectorAll(selector) {
		return this._queryAll(selector)
	}

	querySelector(selector) {
		return this._queryAll(selector)[0] || null
	}
}

function makeCorePage(actionNames) {
	// doc > div#scheduler-datatable > table > tbody > tr > td... +
	// td > div.btn-toolbar > div.d-flex.flex-nowrap > (core icon buttons)
	const doc = new El("document")
	const tableDiv = doc.appendChild(new El("div"))
	tableDiv.setAttribute("id", "scheduler-datatable")
	const table = tableDiv.appendChild(new El("table"))
	const tbody = table.appendChild(new El("tbody"))
	const rows = []
	for (const name of actionNames) {
		const tr = tbody.appendChild(new El("tr"))
		const tdId = tr.appendChild(new El("td"))
		tdId.textContent = "1"
		const tdName = tr.appendChild(new El("td"))
		tdName.textContent = name
		const tdActions = tr.appendChild(new El("td"))
		const toolbar = tdActions.appendChild(new El("div"))
		toolbar.className = "btn-toolbar"
		const inner = toolbar.appendChild(new El("div"))
		inner.className = "d-flex flex-row flex-nowrap align-items-center gap-1 mx-1"
		inner.appendChild(new El("button"))
		inner.appendChild(new El("button"))
		rows.push(tr)
	}
	return { doc, rows }
}

const LABELS = {
	idle: "Run now",
	pending: "…",
	running: "…",
	done: "✓",
	failed: "✗",
	skipped: "−",
	locked: "🔒",
}

// identity-ish translator: returns the key, with {params} substituted
const t = (key, params) => {
	let text = key
	if (params) {
		for (const [k, v] of Object.entries(params)) {
			text = text.split(`{${k}}`).join(String(v))
		}
	}
	return text
}

function fakeWindow(pathname) {
	const listeners = {}
	return {
		location: { pathname },
		listeners,
		addEventListener: (type, fn) => {
			;(listeners[type] ||= []).push(fn)
		},
		dispatch: (type) => {
			for (const fn of listeners[type] || []) fn()
		},
	}
}

async function flush() {
	for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
}

// http fake covering actions + settings + runs; `overrides` can replace post
function makeHttp(overrides = {}) {
	const posts = []
	const runStatuses = overrides.runStatuses || ["pending", "running", "done"]
	let runCalls = 0
	return {
		posts,
		get: async (url) => {
			if (url === "runschedules/actions/") {
				return {
					data: {
						results: [
							{ name: "purgeAgentLog", locked: false },
							{ name: "destructiveAction", locked: false },
						],
					},
				}
			}
			if (url === "runschedules/settings/") {
				return {
					data: { runner: { confirm_actions: overrides.confirmActions || [] } },
				}
			}
			if (url.startsWith("runschedules/runs/")) {
				const status =
					runStatuses[Math.min(runCalls++, runStatuses.length - 1)]
				return { data: { id: 42, status } }
			}
			throw new Error(`unexpected GET ${url}`)
		},
		post:
			overrides.post ||
			(async (url, body) => {
				posts.push({ url, body })
				return { data: { id: 42, status: "pending" } }
			}),
	}
}

function installWith(http, win, doc, extra = {}) {
	return installCorePageButton({
		window: win,
		document: doc,
		http,
		t,
		labels: LABELS,
		sleepFn: async () => {},
		...extra,
	})
}

// ---------------------------------------------------------------------------
// Route detection
// ---------------------------------------------------------------------------

test("isCoreAutomationRoute matches plain and base-prefixed paths", () => {
	assert.equal(
		isCoreAutomationRoute({ pathname: "/configurations/automations" }),
		true
	)
	assert.equal(
		isCoreAutomationRoute({
			pathname: "/ocsreports/configurations/automations",
		}),
		true
	)
	assert.equal(isCoreAutomationRoute({ pathname: "/runschedules" }), false)
	assert.equal(
		isCoreAutomationRoute({ pathname: "/configurations/automations/history/1" }),
		false
	)
	assert.equal(isCoreAutomationRoute({}), false)
})

// ---------------------------------------------------------------------------
// Row matching and injection
// ---------------------------------------------------------------------------

test("matchRowActionName finds the name cell, fails closed otherwise", () => {
	const { rows } = makeCorePage(["purgeAgentLog", "otherAction"])
	assert.equal(
		matchRowActionName(rows[0], ["purgeAgentLog", "otherAction"]),
		"purgeAgentLog"
	)
	assert.equal(matchRowActionName(rows[0], ["nope"]), null)
	assert.equal(matchRowActionName(null, ["purgeAgentLog"]), null)
})

test("injectButtonIntoRow is idempotent, inline and needs a target", () => {
	const { doc, rows } = makeCorePage(["purgeAgentLog"])
	const button = injectButtonIntoRow(rows[0], {
		label: "Run now",
		onClick: () => {},
		doc,
	})
	assert.ok(button)
	assert.equal(button.textContent, "Run now")
	const inner = rows[0].querySelector("div.d-flex.flex-nowrap")
	assert.equal(button.parentNode, inner)
	assert.equal(inner.children[inner.children.length - 1], button)
	assert.equal(button.style.whiteSpace, "nowrap")
	assert.equal(
		injectButtonIntoRow(rows[0], { label: "Run now", onClick: () => {}, doc }),
		null
	)
	const bare = new El("tr")
	bare.appendChild(new El("td"))
	assert.equal(
		injectButtonIntoRow(bare, { label: "Run now", onClick: () => {}, doc }),
		null
	)
})

test("findInjectionTarget prefers the inner flex container, falls back to toolbar", () => {
	const { rows } = makeCorePage(["a"])
	const target = findInjectionTarget(rows[0])
	assert.equal(target.className.includes("flex-nowrap"), true)
	const tr = new El("tr")
	const toolbar = tr.appendChild(new El("div"))
	toolbar.className = "btn-toolbar"
	assert.equal(findInjectionTarget(tr), toolbar)
	assert.equal(findInjectionTarget(new El("tr")), null)
})

test("scanAndInject injects only into rows with known actions", () => {
	const { doc } = makeCorePage(["purgeAgentLog", "unknownRow", "eolUpdate"])
	const injected = scanAndInject(doc, {
		actionNames: ["purgeAgentLog", "eolUpdate"],
		label: "Run now",
		onClick: () => {},
		doc,
	})
	assert.equal(injected, 2)
	assert.equal(
		scanAndInject(new El("div"), {
			actionNames: ["purgeAgentLog"],
			label: "Run now",
			onClick: () => {},
			doc,
		}),
		0
	)
})

// Regression test for the recycled-row bug (found on the live rig): the
// core datatable reuses its <tr> elements across pagination, so the row
// that showed "purgeAgentLog" on page 1 can show "eolUpdate" on page 5.
// A button injected earlier survives inside the recycled row; the rescan
// must REPLACE it instead of trusting the idempotency marker.
test("scanAndInject replaces buttons whose row was recycled to another action", () => {
	const { doc, rows } = makeCorePage(["purgeAgentLog", "eolUpdate"])
	scanAndInject(doc, {
		actionNames: ["purgeAgentLog", "eolUpdate"],
		label: "Run now",
		onClick: () => {},
		doc,
	})
	const stale = rows[0].querySelector("[data-runschedules-injected]")
	assert.equal(stale.getAttribute("data-runschedules-action"), "purgeAgentLog")

	// simulate Vue recycling: same <tr> elements, new cell content
	rows[0].querySelectorAll("td")[1].textContent = "eolUpdate"
	rows[1].querySelectorAll("td")[1].textContent = "purgeAgentLog"

	const injected = scanAndInject(doc, {
		actionNames: ["purgeAgentLog", "eolUpdate"],
		label: "Run now",
		onClick: () => {},
		doc,
	})
	assert.equal(injected, 2, "both stale buttons replaced")
	const nowFirst = rows[0].querySelector("[data-runschedules-injected]")
	assert.notEqual(nowFirst, stale, "stale button was removed")
	assert.equal(nowFirst.getAttribute("data-runschedules-action"), "eolUpdate")
	assert.equal(nowFirst.textContent, "Run now", "fresh label, no status leak")
	// a rescan with unchanged content is a no-op
	assert.equal(
		scanAndInject(doc, {
			actionNames: ["purgeAgentLog", "eolUpdate"],
			label: "Run now",
			onClick: () => {},
			doc,
		}),
		0
	)
})

// ---------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------

test("pollRunUntilFinal updates the button and returns the final run", async () => {
	const statuses = ["running", "running", "done"]
	let calls = 0
	const http = {
		get: async () => {
			const status = statuses[Math.min(calls++, statuses.length - 1)]
			return { data: { id: 7, status } }
		},
	}
	const button = new El("button")
	const final = await pollRunUntilFinal({
		http,
		runId: 7,
		button,
		labels: LABELS,
		sleepFn: async () => {},
	})
	assert.equal(final.status, "done")
	assert.equal(button.textContent, "✓")
	assert.equal(calls, 3)
})

test("pollRunUntilFinal is bounded", async () => {
	const http = { get: async () => ({ data: { id: 7, status: "running" } }) }
	const final = await pollRunUntilFinal({
		http,
		runId: 7,
		button: new El("button"),
		labels: LABELS,
		sleepFn: async () => {},
		maxIterations: 3,
	})
	assert.equal(final, null)
})

test("pollRunUntilFinal stops when asked", async () => {
	const http = { get: async () => ({ data: { id: 7, status: "running" } }) }
	const final = await pollRunUntilFinal({
		http,
		runId: 7,
		button: new El("button"),
		labels: LABELS,
		shouldStop: () => true,
		sleepFn: async () => {},
	})
	assert.equal(final, null)
})

// ---------------------------------------------------------------------------
// Full install flow — the button opens the plugin-style modal
// ---------------------------------------------------------------------------

test("click opens the confirmation modal; submit posts and polls to done", async () => {
	const { doc } = makeCorePage(["purgeAgentLog"])
	const http = makeHttp()
	const win = fakeWindow("/configurations/automations")
	const stop = installWith(http, win, doc)
	await flush()

	const button = doc.querySelector("[data-runschedules-injected]")
	assert.ok(button, "button was injected")
	button.click()
	await flush()

	// the plugin-style modal opened (not a browser confirm)
	const modal = doc.querySelector(`.${MODAL_CLASS}`)
	assert.ok(modal, "modal opened")
	assert.ok(doc.querySelector(`#${POSTPONE_ID}`), "postpone toggle present")
	assert.equal(doc.querySelector(`#${POSTPONE_ID}`).checked, false, "default off")

	// submit via the modal's button
	doc.querySelector(`.${SUBMIT_CLASS}`).click()
	await flush()

	assert.equal(http.posts.length, 1)
	assert.equal(http.posts[0].url, "runschedules/run/purgeAgentLog/")
	assert.deepEqual(http.posts[0].body, {
		confirm: "purgeAgentLog",
		postpone: false,
	})
	// modal closed on success, button shows the final status
	assert.equal(doc.querySelector(`.${MODAL_CLASS}`), null)
	assert.equal(button.textContent, "✓")
	assert.equal(button.disabled, false)
	stop()
})

test("cancel closes the modal and posts nothing", async () => {
	const { doc } = makeCorePage(["purgeAgentLog"])
	const http = makeHttp()
	const win = fakeWindow("/configurations/automations")
	const stop = installWith(http, win, doc)
	await flush()

	doc.querySelector("[data-runschedules-injected]").click()
	await flush()
	assert.ok(doc.querySelector(`.${MODAL_CLASS}`))
	doc.querySelector(`.${CANCEL_CLASS}`).click()
	await flush()
	assert.equal(doc.querySelector(`.${MODAL_CLASS}`), null)
	assert.equal(http.posts.length, 0)
	stop()
})

test("postpone toggle ON is sent to the backend", async () => {
	const { doc } = makeCorePage(["purgeAgentLog"])
	const http = makeHttp()
	const win = fakeWindow("/configurations/automations")
	const stop = installWith(http, win, doc)
	await flush()

	doc.querySelector("[data-runschedules-injected]").click()
	await flush()
	doc.querySelector(`#${POSTPONE_ID}`).checked = true
	doc.querySelector(`.${SUBMIT_CLASS}`).click()
	await flush()

	assert.deepEqual(http.posts[0].body, {
		confirm: "purgeAgentLog",
		postpone: true,
	})
	stop()
})

test("destructive action requires typing the name before submit", async () => {
	const { doc } = makeCorePage(["destructiveAction"])
	const http = makeHttp({ confirmActions: ["destructiveAction"] })
	const win = fakeWindow("/configurations/automations")
	const stop = installWith(http, win, doc)
	await flush()

	doc.querySelector("[data-runschedules-injected]").click()
	await flush()
	const submit = doc.querySelector(`.${SUBMIT_CLASS}`)
	const input = doc.querySelector(`#${CONFIRM_INPUT_ID}`)
	assert.ok(input, "typed-confirm input present")
	assert.equal(submit.disabled, true, "submit disabled while input empty")

	input.setValue("wrong")
	assert.equal(submit.disabled, true)
	input.setValue("destructiveAction")
	assert.equal(submit.disabled, false)

	submit.click()
	await flush()
	assert.deepEqual(http.posts[0].body, {
		confirm: "destructiveAction",
		postpone: false,
	})
	stop()
})

test("submit failure keeps the modal open with the error inline", async () => {
	const { doc } = makeCorePage(["purgeAgentLog"])
	const http = makeHttp({
		post: async () => {
			const err = new Error("conflict")
			err.response = { status: 409, data: { detail: "already running" } }
			throw err
		},
	})
	const win = fakeWindow("/configurations/automations")
	const stop = installWith(http, win, doc)
	await flush()

	doc.querySelector("[data-runschedules-injected]").click()
	await flush()
	doc.querySelector(`.${SUBMIT_CLASS}`).click()
	await flush()

	const modal = doc.querySelector(`.${MODAL_CLASS}`)
	assert.ok(modal, "modal stays open on error")
	const errorBox = doc.querySelector(`.${ERROR_CLASS}`)
	assert.ok(errorBox)
	assert.equal(errorBox.textContent, "runschedules.error_already_running")
	assert.ok(!errorBox.className.includes("d-none"), "error visible")
	stop()
})

test("nothing injected off the core route", async () => {
	const { doc } = makeCorePage(["purgeAgentLog"])
	const http = makeHttp()
	const win = fakeWindow("/runschedules")
	const stop = installWith(http, win, doc)
	await flush()
	assert.equal(doc.querySelector("[data-runschedules-injected]"), null)
	stop()
})

test("pagehide stops the machinery (no modal, no posts)", async () => {
	const { doc } = makeCorePage(["purgeAgentLog"])
	const http = makeHttp()
	const win = fakeWindow("/configurations/automations")
	const stop = installWith(http, win, doc)
	await flush()
	assert.ok((win.listeners.pagehide || []).length > 0, "pagehide wired")
	win.dispatch("pagehide")
	doc.querySelector("[data-runschedules-injected]").click()
	await flush()
	assert.equal(doc.querySelector(`.${MODAL_CLASS}`), null)
	assert.equal(http.posts.length, 0)
	stop()
})

test("a second click while the modal is open does not stack modals", async () => {
	const { doc } = makeCorePage(["purgeAgentLog"])
	const http = makeHttp()
	const win = fakeWindow("/configurations/automations")
	const stop = installWith(http, win, doc)
	await flush()

	const button = doc.querySelector("[data-runschedules-injected]")
	button.click()
	await flush()
	button.click()
	await flush()
	assert.equal(doc.querySelectorAll(`.${MODAL_CLASS}`).length, 1)
	stop()
})

// Regression test for the recycled-row bug: even when no rescan has run
// yet (button still carries the previous action's attribute), the click
// handler must resolve the action from the row's CURRENT content.
test("click resolves the action from the row's current content, not the injection-time name", async () => {
	const { doc, rows } = makeCorePage(["purgeAgentLog"])
	const http = makeHttp()
	const win = fakeWindow("/configurations/automations")
	const stop = installWith(http, win, doc)
	await flush()

	// simulate Vue recycling the row to a different action AFTER injection
	rows[0].querySelectorAll("td")[1].textContent = "destructiveAction"

	doc.querySelector("[data-runschedules-injected]").click()
	await flush()
	const modal = doc.querySelector(`.${MODAL_CLASS}`)
	assert.ok(modal, "modal opened for the row's current action")
	doc.querySelector(`.${SUBMIT_CLASS}`).click()
	await flush()
	assert.equal(http.posts.length, 1)
	assert.equal(
		http.posts[0].url,
		"runschedules/run/destructiveAction/",
		"the run targets the action the row currently displays"
	)
	stop()
})

test("click fails closed when the row matches no known action", async () => {
	const { doc, rows } = makeCorePage(["purgeAgentLog"])
	const http = makeHttp()
	const win = fakeWindow("/configurations/automations")
	const stop = installWith(http, win, doc)
	await flush()

	rows[0].querySelectorAll("td")[1].textContent = "unknownAction"
	doc.querySelector("[data-runschedules-injected]").click()
	await flush()
	assert.equal(doc.querySelector(`.${MODAL_CLASS}`), null, "no modal")
	assert.equal(http.posts.length, 0, "no run triggered")
	stop()
})
