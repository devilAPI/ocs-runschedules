// "Run now" button on the CORE Automated actions page
// (Configuration -> General -> Automated actions, route
// /configurations/automations).
//
// MECHANISM (see docs/FINDINGS.md §4): the v3 console exposes no extension
// slot on this core page and the plugin API cannot override routes or
// components, so this module performs a runtime DOM mount from
// extension-owned JS. NO core file is modified. Limits, documented in the
// README: the injection depends on core DOM structure (the
// `#scheduler-datatable` table, its row markup and the actions toolbar's
// inner no-wrap flex container). A core update that changes that markup can
// break the button silently; the extension's own Schedules page is the
// stable path. Every lookup fails closed: missing table/rows/targets simply
// inject nothing.
//
// The injected button uses the same POST endpoint as the Schedules page and
// shows live status in the button label (idle -> pending -> running ->
// done/failed) by polling the run detail endpoint.

import { isActiveRun, POLL_INTERVAL_MS, POLL_MAX_ITERATIONS } from "./runStatus.js"

export const CORE_AUTOMATION_ROUTE = "/configurations/automations"
export const DATATABLE_ID = "scheduler-datatable"
const INJECTED_ATTR = "data-runschedules-injected"

// True when the console is currently showing the core Automated actions
// page. The console may be served under a base path prefix, so the check is
// a suffix match on the pathname.
export function isCoreAutomationRoute(locationLike) {
	const path = String(locationLike?.pathname || "")
	return path.endsWith(CORE_AUTOMATION_ROUTE)
}

// Find the action name of a core datatable row: the cell whose trimmed text
// exactly equals one of the known action names. Returns null when no cell
// matches (fail closed).
export function matchRowActionName(row, actionNames) {
	const cells = row?.querySelectorAll?.("td") || []
	for (const cell of cells) {
		const text = (cell.textContent || "").trim()
		if (actionNames.includes(text)) return text
	}
	return null
}

// The injection target inside a core datatable row: the inner no-wrap flex
// container of the actions toolbar (`b-button-toolbar` renders
// .btn-toolbar > div.d-flex.flex-nowrap > buttons). Injecting into the
// toolbar ROOT made the button wrap onto a second line on rows whose icon
// count differs (bootstrap .btn-toolbar wraps); injecting into the inner
// flex container keeps the button inline and evenly placed on every row and
// at every zoom/scaling. Falls back to the toolbar root when the inner
// container is absent (fail-soft, still functional).
export function findInjectionTarget(row) {
	if (!row) return null
	const toolbar = row.querySelector(".btn-toolbar")
	if (!toolbar) return null
	const inner = toolbar.querySelector("div.d-flex.flex-nowrap")
	return inner || toolbar
}

// Inject one "Run now" button into a row's injection target. Idempotent: a
// row already carrying our marker is left untouched. Returns the created
// button or null. The button is styled no-wrap/no-shrink so it stays inline
// with the core action icons at any scaling.
export function injectButtonIntoRow(row, { label, onClick, doc }) {
	const target = findInjectionTarget(row)
	if (!target) return null
	if (target.querySelector(`[${INJECTED_ATTR}]`)) return null
	const documentRef = doc || row.ownerDocument
	const button = documentRef.createElement("button")
	button.type = "button"
	button.className = "btn btn-sm btn-outline-primary"
	button.style.whiteSpace = "nowrap"
	button.style.flexShrink = "0"
	button.setAttribute(INJECTED_ATTR, "1")
	button.textContent = label
	button.addEventListener("click", (event) => {
		event.preventDefault()
		event.stopPropagation()
		onClick(button)
	})
	target.appendChild(button)
	return button
}

// Scan the core datatable and inject buttons for every row whose action
// name is known. Returns the number of buttons injected.
export function scanAndInject(root, { actionNames, label, onClick, doc }) {
	const table = root?.querySelector?.(`#${DATATABLE_ID}`)
	if (!table) return 0
	const rows = table.querySelectorAll("tbody tr")
	let injected = 0
	for (const row of rows) {
		const name = matchRowActionName(row, actionNames)
		if (!name) continue
		const button = injectButtonIntoRow(row, {
			label,
			doc,
			onClick: (btn) => onClick(name, btn),
		})
		if (button) injected += 1
	}
	return injected
}

// Poll one run until it reaches a final status, updating the button label.
// Bounded by POLL_MAX_ITERATIONS; aborts when `shouldStop()` returns true
// (component unmounted / navigation away).
export async function pollRunUntilFinal({
	http,
	runId,
	button,
	labels,
	shouldStop = () => false,
	sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
	maxIterations = POLL_MAX_ITERATIONS,
}) {
	for (let i = 0; i < maxIterations; i++) {
		if (shouldStop()) return null
		let run = null
		try {
			const res = await http.get(`runschedules/runs/${runId}/`)
			run = res?.data || null
		} catch (e) {
			// transient poll failure: keep polling, the audit row is
			// authoritative server-side
		}
		if (run && button && button.isConnected !== false) {
			button.textContent = labels[run.status] || labels.running
		}
		if (run && !isActiveRun(run.status)) return run
		await sleepFn(POLL_INTERVAL_MS)
	}
	return null
}

// Install the core-page button machinery. Returns a stop() function.
// `ctx` carries the injectables (window/document/http/labels/confirmFn) so
// the whole flow is unit-testable without a browser.
export function installCorePageButton(ctx) {
	const {
		window: windowRef,
		document: doc,
		http,
		labels,
		confirmFn,
		onError = () => {},
		sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
	} = ctx
	if (!windowRef || !doc || !http) return () => {}

	let stopped = false
	let observer = null
	let actionNames = []

	const stop = () => {
		stopped = true
		if (observer) observer.disconnect()
	}

	const refreshActionNames = async () => {
		try {
			const res = await http.get("runschedules/actions/")
			const results = res?.data?.results || []
			actionNames = results.map((a) => a.name).filter(Boolean)
		} catch (e) {
			actionNames = []
		}
	}

	const handleRunClick = async (name, button) => {
		if (stopped) return
		let confirmed = false
		try {
			confirmed = await confirmFn(name)
		} catch (e) {
			confirmed = false
		}
		if (!confirmed || stopped) return
		button.disabled = true
		button.textContent = labels.pending
		let run = null
		try {
			// NOT retried: a retry could start a second run
			const res = await http.post(`runschedules/run/${encodeURIComponent(name)}/`, {
				confirm: name,
			})
			run = res?.data || null
		} catch (e) {
			button.disabled = false
			button.textContent = labels.idle
			onError(e)
			return
		}
		if (!run?.id) {
			button.disabled = false
			button.textContent = labels.idle
			return
		}
		const final = await pollRunUntilFinal({
			http,
			runId: run.id,
			button,
			labels,
			shouldStop: () => stopped,
			sleepFn,
		})
		button.disabled = false
		if (final) {
			button.textContent = labels[final.status] || labels.idle
		} else if (!stopped) {
			button.textContent = labels.idle
		}
	}

	const rescan = () => {
		if (stopped) return
		if (!isCoreAutomationRoute(windowRef.location)) return
		scanAndInject(doc, {
			actionNames,
			label: labels.idle,
			doc,
			onClick: handleRunClick,
		})
	}

	const start = async () => {
		await refreshActionNames()
		if (stopped) return
		rescan()
		if (typeof MutationObserver === "function") {
			observer = new MutationObserver(() => rescan())
			observer.observe(doc.body || doc.documentElement, {
				childList: true,
				subtree: true,
			})
		}
		windowRef.addEventListener?.("popstate", rescan)
		// Review finding: the returned stop() was never called by the
		// plugin, leaving the observer alive for the whole session.
		// Disconnect on page hide (navigation away / tab close / logout
		// redirect) so no observer or poller outlives the page.
		windowRef.addEventListener?.("pagehide", stop)
	}

	start()
	return stop
}
