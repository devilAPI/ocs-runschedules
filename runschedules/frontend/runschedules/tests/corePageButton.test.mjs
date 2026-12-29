// Node tests for lib/corePageButton.js — the runtime DOM mount that adds
// "Run now" buttons to the CORE Automated actions page.
//
// A minimal fake DOM (no browser, no jsdom) implements exactly the APIs the
// module uses: querySelector(All) for the handful of selectors involved,
// createElement, appendChild, addEventListener, textContent, setAttribute.
// This keeps the injection logic itself under test: row matching,
// idempotency, fail-closed behavior, the confirm -> POST -> poll flow.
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
	}

	appendChild(child) {
		child.parentNode = this
		this.children.push(child)
		return child
	}

	createElement(tag) {
		return new El(tag)
	}

	setAttribute(key, value) {
		this.attributes[key] = String(value)
	}

	addEventListener(type, fn) {
		;(this.listeners[type] ||= []).push(fn)
	}

	click() {
		for (const fn of this.listeners.click || []) {
			fn({ preventDefault() {}, stopPropagation() {} })
		}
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
			return all.filter((e) => e.attributes.id === id)
		}
		if (selector.startsWith("[")) {
			const attr = selector.slice(1, -1)
			return all.filter((e) => attr in e.attributes)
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
	// — mirrors the real Datatable markup, where the inner no-wrap flex
	// container is the injection target that keeps buttons inline.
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
		// two core icon buttons, like edit + history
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
	// injected into the inner no-wrap flex container, after the core icons,
	// so it stays inline on every row regardless of icon count
	const inner = rows[0].querySelector("div.d-flex.flex-nowrap")
	assert.equal(button.parentNode, inner)
	assert.equal(inner.children[inner.children.length - 1], button)
	assert.equal(button.style.whiteSpace, "nowrap")
	// second injection into the same row is a no-op
	assert.equal(
		injectButtonIntoRow(rows[0], { label: "Run now", onClick: () => {}, doc }),
		null
	)
	// a row without a toolbar gets nothing (fail closed)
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
	// toolbar without inner container: fall back to the toolbar root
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
	// no table at all: fail closed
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
// Full install flow
// ---------------------------------------------------------------------------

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

test("installCorePageButton: confirm -> POST -> poll -> final label", async () => {
	const { doc } = makeCorePage(["purgeAgentLog"])
	const posts = []
	const runStatuses = ["pending", "running", "done"]
	let runCalls = 0
	const http = {
		get: async (url) => {
			if (url === "runschedules/actions/") {
				return {
					data: { results: [{ name: "purgeAgentLog" }] },
				}
			}
			if (url.startsWith("runschedules/runs/")) {
				const status =
					runStatuses[Math.min(runCalls++, runStatuses.length - 1)]
				return { data: { id: 42, status } }
			}
			throw new Error(`unexpected GET ${url}`)
		},
		post: async (url, body) => {
			posts.push({ url, body })
			return { data: { id: 42, status: "pending" } }
		},
	}

	const stop = installCorePageButton({
		window: fakeWindow("/configurations/automations"),
		document: doc,
		http,
		labels: LABELS,
		confirmFn: async () => true,
		sleepFn: async () => {},
	})
	await flush()

	const button = doc.querySelector("[data-runschedules-injected]")
	assert.ok(button, "button was injected")
	assert.equal(button.textContent, "Run now")

	button.click()
	await flush()

	assert.equal(posts.length, 1)
	assert.equal(posts[0].url, "runschedules/run/purgeAgentLog/")
	assert.deepEqual(posts[0].body, { confirm: "purgeAgentLog" })
	assert.equal(button.textContent, "✓")
	assert.equal(button.disabled, false)
	stop()
})

test("installCorePageButton: declining the confirmation posts nothing", async () => {
	const { doc } = makeCorePage(["purgeAgentLog"])
	let posts = 0
	const http = {
		get: async (url) =>
			url === "runschedules/actions/"
				? { data: { results: [{ name: "purgeAgentLog" }] } }
				: { data: { id: 1, status: "done" } },
		post: async () => {
			posts += 1
			return { data: { id: 1 } }
		},
	}
	const stop = installCorePageButton({
		window: fakeWindow("/configurations/automations"),
		document: doc,
		http,
		labels: LABELS,
		confirmFn: async () => false,
		sleepFn: async () => {},
	})
	await flush()
	doc.querySelector("[data-runschedules-injected]").click()
	await flush()
	assert.equal(posts, 0)
	stop()
})

test("installCorePageButton: nothing injected off the core route", async () => {
	const { doc } = makeCorePage(["purgeAgentLog"])
	const http = {
		get: async () => ({ data: { results: [{ name: "purgeAgentLog" }] } }),
		post: async () => ({ data: { id: 1 } }),
	}
	const stop = installCorePageButton({
		window: fakeWindow("/runschedules"),
		document: doc,
		http,
		labels: LABELS,
		confirmFn: async () => true,
		sleepFn: async () => {},
	})
	await flush()
	assert.equal(doc.querySelector("[data-runschedules-injected]"), null)
	stop()
})

test("installCorePageButton: POST failure resets the button and reports", async () => {
	const { doc } = makeCorePage(["purgeAgentLog"])
	const errors = []
	const http = {
		get: async (url) =>
			url === "runschedules/actions/"
				? { data: { results: [{ name: "purgeAgentLog" }] } }
				: { data: { id: 1, status: "done" } },
		post: async () => {
			const err = new Error("conflict")
			err.response = { status: 409, data: { detail: "already running" } }
			throw err
		},
	}
	const stop = installCorePageButton({
		window: fakeWindow("/configurations/automations"),
		document: doc,
		http,
		labels: LABELS,
		confirmFn: async () => true,
		onError: (e) => errors.push(e),
		sleepFn: async () => {},
	})
	await flush()
	const button = doc.querySelector("[data-runschedules-injected]")
	button.click()
	await flush()
	assert.equal(errors.length, 1)
	assert.equal(button.textContent, "Run now")
	assert.equal(button.disabled, false)
	stop()
})

test("installCorePageButton: pagehide stops the machinery (no more posts)", async () => {
	const { doc } = makeCorePage(["purgeAgentLog"])
	let posts = 0
	const http = {
		get: async (url) =>
			url === "runschedules/actions/"
				? { data: { results: [{ name: "purgeAgentLog" }] } }
				: { data: { id: 1, status: "done" } },
		post: async () => {
			posts += 1
			return { data: { id: 1 } }
		},
	}
	const win = fakeWindow("/configurations/automations")
	const stop = installCorePageButton({
		window: win,
		document: doc,
		http,
		labels: LABELS,
		confirmFn: async () => true,
		sleepFn: async () => {},
	})
	await flush()
	// the lib wires pagehide to its internal stop (review finding: the
	// returned stop() was never called by the plugin)
	assert.ok((win.listeners.pagehide || []).length > 0, "pagehide wired")
	win.dispatch("pagehide")
	doc.querySelector("[data-runschedules-injected]").click()
	await flush()
	assert.equal(posts, 0)
	stop()
})
