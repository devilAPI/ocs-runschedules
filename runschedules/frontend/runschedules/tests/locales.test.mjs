// Locale parity check for the runschedules extension frontend.
// - all three locales parse and expose identical key sets
// - every locale file has exactly one top-level namespace: runschedules
// - the Version & updates card title is exactly the plugin-named string
//
// Run: node --test tests/   (from runschedules/frontend/runschedules)
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const localesDir = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"locales"
)
const locales = ["en", "fr", "de"]

function flatten(obj, prefix = "") {
	const keys = new Set()
	for (const [key, value] of Object.entries(obj)) {
		const path = prefix ? `${prefix}.${key}` : key
		if (value && typeof value === "object" && !Array.isArray(value)) {
			for (const sub of flatten(value, path)) keys.add(sub)
		} else {
			keys.add(path)
		}
	}
	return keys
}

const sets = {}
for (const loc of locales) {
	sets[loc] = flatten(
		JSON.parse(readFileSync(join(localesDir, `${loc}.json`), "utf8"))
	)
}

test("all locales parse and have identical key sets", () => {
	for (const a of locales) {
		for (const b of locales) {
			if (a === b) continue
			const missing = [...sets[a]].filter((k) => !sets[b].has(k))
			assert.deepEqual(
				missing,
				[],
				`${b}.json misses keys present in ${a}.json`
			)
		}
	}
})

test("every locale file has exactly one top-level namespace: runschedules", () => {
	for (const loc of locales) {
		const data = JSON.parse(
			readFileSync(join(localesDir, `${loc}.json`), "utf8")
		)
		assert.deepEqual(
			Object.keys(data),
			["runschedules"],
			`${loc}.json must contain only the runschedules namespace`
		)
	}
})

test("required keys exist in every locale", () => {
	for (const loc of locales) {
		for (const required of [
			"runschedules.menu_title",
			"runschedules.page_title",
			"runschedules.run_now",
			"runschedules.version_title",
			"runschedules.confirm_warn_recurrence",
			"runschedules.state_running",
		]) {
			assert.ok(sets[loc].has(required), `${loc}.json misses ${required}`)
		}
	}
})

test("the Version & updates card is named with the plugin name (en)", () => {
	const en = JSON.parse(readFileSync(join(localesDir, "en.json"), "utf8"))
	assert.equal(
		en.runschedules.version_title,
		"ocs-runschedules — Version & updates"
	)
})
