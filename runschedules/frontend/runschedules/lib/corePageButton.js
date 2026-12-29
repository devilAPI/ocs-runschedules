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
// The injected button opens the SAME confirmation modal as the plugin
// Schedules page (lib/corePageModal.js — same markup classes, same i18n
// keys, same postpone toggle default OFF, same typed confirmation for
// destructive actions, same POST contract) and then shows live status in
// the button label (idle -> pending -> running -> done/failed) by polling
// the run detail endpoint.

import { isActiveRun, POLL_INTERVAL_MS, POLL_MAX_ITERATIONS } from "./runStatus.js"
import { openRunConfirmModal } from "./corePageModal.js"

export const CORE_AUTOMATION_ROUTE = "/configurations/automations"
export const DATATABLE_ID = "scheduler-datatable"
const INJECTED_ATTR = "data-runschedules-injected"
// Records which action a button was injected for. The core datatable
// RECYCLES its <tr> elements across pagination (the row that showed action
// A on page 1 shows action B on page 5), and an injected button survives
// inside the recycled row because Vue does not manage foreign children.
// The attribute lets a rescan detect the mismatch and replace the button;
// the click handler additionally re-resolves the name from the row's
// CURRENT content, so a stale button can never trigger the wrong action.
const ACTION_ATTR = "data-runschedules-action"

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
// row already carrying our marker is left untouched (scanAndInject replaces
// stale buttons before calling this). Returns the created button or null.
// The button is styled no-wrap/no-shrink so it stays inline with the core
// action icons at any scaling. `actionName` is recorded on the button for
// stale-detection on rescan; the click handler re-resolves the name from
// the row at click time and never trusts this attribute for execution.
export function injectButtonIntoRow(row, { label, onClick, doc, actionName }) {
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
	if (actionName) button.setAttribute(ACTION_ATTR, actionName)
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
// name is known. Returns the number of buttons injected. A row that already
// carries our button is left untouched ONLY when the button's recorded
// action still matches the row's current action name; otherwise the stale
// button is removed and re-injected (recycled-row fix, see ACTION_ATTR).
export function scanAndInject(root, { actionNames, label, onClick, doc }) {
	const table = root?.querySelector?.(`#${DATATABLE_ID}`)
	if (!table) return 0
	const rows = table.querySelectorAll("tbody tr")
	let injected = 0
	for (const row of rows) {
		const name = matchRowActionName(row, actionNames)
		if (!name) continue
		const target = findInjectionTarget(row)
		if (!target) continue
		const existing = target.querySelector(`[${INJECTED_ATTR}]`)
		if (existing) {
			if (existing.getAttribute(ACTION_ATTR) === name) continue
			existing.remove()
		}
		const button = injectButtonIntoRow(row, {
			label,
			doc,
			actionName: name,
			onClick: (btn) => onClick(btn, name),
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
		t, // translator: t(key, params) — same keys as the plugin modal
		sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
	} = ctx
	if (!windowRef || !doc || !http || !t) return () => {}

	let stopped = false
	let observer = null
	let actionNames = []
	const actionsByName = new Map() // name -> {locked}
	let confirmActions = new Set()
	let openModal = null // guard: never stack two confirmation modals
	let opening = false // synchronous guard while the context refresh awaits

	const stop = () => {
		stopped = true
		if (observer) observer.disconnect()
		if (openModal) {
			openModal.close()
			openModal = null
		}
	}

	// Action names + lock state + the destructive-action list (settings
	// endpoint, readable by any authenticated user). Failures degrade to
	// empty sets: the server re-validates everything anyway.
	const refreshContext = async () => {
		try {
			const res = await http.get("runschedules/actions/")
			const results = res?.data?.results || []
			actionNames = results.map((a) => a.name).filter(Boolean)
			actionsByName.clear()
			for (const a of results) {
				if (a?.name) actionsByName.set(a.name, { locked: !!a.locked })
			}
		} catch (e) {
			actionNames = []
			actionsByName.clear()
		}
		try {
			const res = await http.get("runschedules/settings/")
			confirmActions = new Set(res?.data?.runner?.confirm_actions || [])
		} catch (e) {
			confirmActions = new Set()
		}
	}

	// Same error mapping as the plugin Schedules modal (same popup).
	const mapRunError = (e) => {
		const status = e?.response?.status
		if (status === 409) return t("runschedules.error_already_running")
		if (status === 429) return t("runschedules.error_concurrency_cap")
		if (status === 403) return t("runschedules.error_forbidden")
		return e?.response?.data?.detail || e?.message || String(e)
	}

	// Walk up to the enclosing <tr> (portable across real DOM and the
	// test fake DOM: no reliance on Element.closest).
	const findRowOf = (node) => {
		let cur = node
		while (cur && cur.tagName !== "TR") cur = cur.parentNode
		return cur || null
	}

	const handleRunClick = async (button) => {
		if (stopped || openModal || opening) return
		opening = true
		try {
			// Refresh the context first so the modal's locked warning and the
			// destructive-action list reflect the CURRENT server state, not the
			// state at page load (the server re-validates everything anyway).
			await refreshContext()
		} finally {
			opening = false
		}
		if (stopped || openModal) return
		// Resolve the action from the row's CURRENT content at click time.
		// The datatable recycles <tr> elements across pagination, so a name
		// captured at injection time can belong to a different action (found
		// in review: clicking "Run now" on page 5 executed the page-1 action
		// in the same row position). Fail closed when nothing matches:
		// better no run than a wrong-action run.
		const row = findRowOf(button)
		const name = row ? matchRowActionName(row, actionNames) : null
		if (!name) {
			console.warn(
				"runschedules: clicked row matches no known action; refusing to run"
			)
			return
		}
		button.setAttribute(ACTION_ATTR, name)
		openModal = openRunConfirmModal({
			document: doc,
			window: windowRef,
			t,
			actionName: name,
			confirmRequired: confirmActions.has(name),
			locked: actionsByName.get(name)?.locked || false,
			onSubmit: async ({ postpone, confirm }) => {
				// NOT retried: a retry could start a second run
				try {
					const res = await http.post(
						`runschedules/run/${encodeURIComponent(name)}/`,
						{ confirm, postpone }
					)
					return res?.data || null
				} catch (e) {
					throw new Error(mapRunError(e))
				}
			},
			onSuccess: async (run) => {
				openModal = null
				if (!run?.id || stopped) return
				button.disabled = true
				button.textContent = labels.pending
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
			},
			onClose: () => {
				openModal = null
			},
		})
	}

	// Retry the context load when it previously failed (empty action list):
	// without action names no button can be injected, and a transient
	// failure at page load must not leave the core page buttonless for the
	// whole session. The cooldown bounds the retry rate.
	let lastContextAttempt = 0
	const rescan = () => {
		if (stopped) return
		if (!isCoreAutomationRoute(windowRef.location)) return
		if (actionNames.length === 0 && Date.now() - lastContextAttempt > 5000) {
			lastContextAttempt = Date.now()
			refreshContext().then(() => {
				if (!stopped) rescan()
			})
			return
		}
		scanAndInject(doc, {
			actionNames,
			label: labels.idle,
			doc,
			onClick: handleRunClick,
		})
	}

	const start = async () => {
		// Install the observer FIRST: the datatable may render or re-render
		// while the initial context fetch is in flight, and every mutation
		// must trigger a rescan so no row is missed.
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
		await refreshContext()
		lastContextAttempt = Date.now()
		if (stopped) return
		rescan()
	}

	start()
	return stop
}
