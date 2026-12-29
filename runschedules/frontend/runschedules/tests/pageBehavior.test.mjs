// Component-level tests for the RunSchedules page shell: permission gate
// and the dismissible update notice (per-version dismissal remembered in
// localStorage, best-effort check that never breaks the page).
import test from "node:test"
import assert from "node:assert/strict"

import { createComponent, PAGE_PERMISSIONS } from "../components/RunschedPage.js"

function fakeApi(overrides = {}) {
	return {
		getComponent: () => ({}),
		importModule: async () => ({ createComponent: async () => ({}) }),
		hasPermissions: () => true,
		http: {
			get: async (url) => {
				if (url === "myaccount/") {
					return { data: { full_permissions: PAGE_PERMISSIONS } }
				}
				if (url === "runschedules/settings/") {
					return { data: { installed_version: "1.0.0" } }
				}
				return { data: {} }
			},
		},
		...overrides,
	}
}

function lsStore() {
	const m = new Map()
	return {
		getItem: (k) => (m.has(k) ? m.get(k) : null),
		setItem: (k, v) => m.set(k, String(v)),
		removeItem: (k) => m.delete(k),
		_m: m,
	}
}

async function makeCtx(api, overrides = {}) {
	const options = await createComponent(api)
	const ctx = {
		...options.data(),
		$t: (k) => k,
		$route: { query: {} },
	}
	for (const [name, fn] of Object.entries(options.methods || {})) {
		ctx[name] = fn.bind(ctx)
	}
	Object.assign(ctx, overrides)
	ctx.gate = {
		begin: () => ({ signal: undefined }),
		isCurrent: () => true,
		finish: () => true,
		cancel: () => {},
	}
	return { ctx, options }
}

test("page requires the view permission", async () => {
	const { ctx } = await makeCtx(fakeApi())
	ctx.applyPermissions(new Set())
	assert.equal(ctx.canView, false)
	assert.equal(ctx.errored, true)
	ctx.applyPermissions(new Set(PAGE_PERMISSIONS))
	assert.equal(ctx.canView, true)
	assert.equal(ctx.errored, false)
})

test("update notice appears for a newer release and dismisses per version", async () => {
	const storage = lsStore()
	const realLocalStorage = global.localStorage
	global.localStorage = storage
	// newer release available
	const realFetch = global.fetch
	global.fetch = async () => ({
		ok: true,
		json: async () => ({
			tag_name: "v9.9.9",
			html_url: "https://github.com/devilAPI/ocs-runschedules/releases/tag/v9.9.9",
		}),
	})
	try {
		const { ctx } = await makeCtx(fakeApi())
		await ctx.checkUpdateNotice()
		assert.equal(ctx.updateNotice?.version, "9.9.9")

		ctx.dismissUpdateNotice()
		assert.equal(ctx.updateNotice, null)
		assert.equal(storage.getItem("runschedules_update_dismissed_9.9.9"), "1")

		// a dismissed version stays dismissed...
		await ctx.checkUpdateNotice()
		assert.equal(ctx.updateNotice, null)

		// ...but a NEWER version shows the notice again
		global.fetch = async () => ({
			ok: true,
			json: async () => ({
				tag_name: "v10.0.0",
				html_url: "https://github.com/x/releases/tag/v10.0.0",
			}),
		})
		// bypass the 1h cache: prime it with an expired entry
		storage.setItem(
			"runschedules_latest_release",
			JSON.stringify({ ts: 0, version: "9.9.9", url: "https://x" })
		)
		await ctx.checkUpdateNotice()
		assert.equal(ctx.updateNotice?.version, "10.0.0")
	} finally {
		global.fetch = realFetch
		if (realLocalStorage === undefined) delete global.localStorage
		else global.localStorage = realLocalStorage
	}
})

test("update notice fails silently when offline", async () => {
	const realFetch = global.fetch
	global.fetch = async () => {
		throw new Error("offline")
	}
	try {
		const { ctx } = await makeCtx(fakeApi())
		await ctx.checkUpdateNotice()
		assert.equal(ctx.updateNotice, null)
		assert.equal(ctx.errored, false)
	} finally {
		global.fetch = realFetch
	}
})
