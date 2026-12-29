// Node tests for the shared lib/tabPermissions.js helpers (vendored
// byte-identical across the suite, STYLEGUIDE.md "Shared modules") and the
// RunSchedules page tab wiring (Settings tab last, ?tab= honored when
// authorized).
import test from "node:test"
import assert from "node:assert/strict"

import {
	chooseActiveTab,
	filterAuthorizedTabs,
} from "../lib/tabPermissions.js"
import {
	createComponent,
	PAGE_PERMISSIONS,
	TAB_PERMISSIONS,
} from "../components/RunschedPage.js"

const TABS = [
	{ key: "schedules", label: "runschedules.tab_schedules" },
	{ key: "history", label: "runschedules.tab_history" },
	{ key: "settings", label: "runschedules.tab_settings" },
]

test("filterAuthorizedTabs keeps only tabs whose permissions are granted", () => {
	const perms = { schedules: ["a"], history: ["a", "b"], settings: ["a"] }
	assert.deepEqual(
		filterAuthorizedTabs(TABS, new Set(["a"]), perms).map((t) => t.key),
		["schedules", "settings"]
	)
	assert.deepEqual(
		filterAuthorizedTabs(TABS, new Set(["a", "b"]), perms).map((t) => t.key),
		["schedules", "history", "settings"]
	)
	assert.deepEqual(filterAuthorizedTabs(TABS, new Set(), perms), [])
	// a tab without an entry requires nothing
	assert.deepEqual(
		filterAuthorizedTabs([{ key: "x" }], new Set(), {}).map((t) => t.key),
		["x"]
	)
})

test("chooseActiveTab honors the requested tab, else the first authorized", () => {
	assert.equal(chooseActiveTab(TABS, "settings"), "settings")
	assert.equal(chooseActiveTab(TABS, "nope"), "schedules")
	assert.equal(chooseActiveTab(TABS, null), "schedules")
	assert.equal(chooseActiveTab([], "settings"), null)
	assert.equal(chooseActiveTab(null, "settings"), null)
})

function fakeApi() {
	return {
		getComponent: () => ({}),
		importModule: async () => ({ createComponent: async () => ({}) }),
		hasPermissions: () => true,
		http: { get: async () => ({ data: {} }) },
	}
}

async function makeCtx(api, query = {}) {
	const options = await createComponent(api)
	const ctx = {
		...options.data(),
		$t: (k) => k,
		$route: { query },
	}
	for (const [name, fn] of Object.entries(options.methods || {})) {
		ctx[name] = fn.bind(ctx)
	}
	ctx.gate = {
		begin: () => ({ signal: undefined }),
		isCurrent: () => true,
		finish: () => true,
		cancel: () => {},
	}
	return ctx
}

test("page exposes Schedules, History and Settings tabs, Settings last", async () => {
	const ctx = await makeCtx(fakeApi())
	ctx.applyPermissions(new Set(PAGE_PERMISSIONS))
	assert.deepEqual(
		ctx.visibleTabs.map((t) => t.key),
		["schedules", "history", "settings"]
	)
	assert.equal(ctx.activeTab, "schedules")
	// every tab is covered by the permission map
	for (const t of ctx.visibleTabs) {
		assert.ok(TAB_PERMISSIONS[t.key], `no permission entry for ${t.key}`)
	}
})

test("?tab=settings is honored when authorized", async () => {
	const ctx = await makeCtx(fakeApi(), { tab: "settings" })
	// created() stores the requested tab; simulate it (created() also starts
	// the permission check, which these unit tests drive manually)
	ctx.requestedTab = "settings"
	ctx.applyPermissions(new Set(PAGE_PERMISSIONS))
	assert.equal(ctx.activeTab, "settings")
})

test("without the view permission no tab is visible", async () => {
	const ctx = await makeCtx(fakeApi(), { tab: "settings" })
	ctx.applyPermissions(new Set())
	assert.equal(ctx.canView, false)
	assert.deepEqual(ctx.visibleTabs, [])
	assert.equal(ctx.activeTab, null)
})
