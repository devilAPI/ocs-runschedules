// Node tests for lib/identity.js: the per-extension declaration that lets
// the shared suite modules (updateCheck.js, tabPermissions.js,
// components/VersionCard.js) stay byte-identical across the three
// extensions (STYLEGUIDE.md "Shared modules").
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import {
	EXTENSION_NAME,
	GITHUB_REPO_URL,
	I18N_PREFIX,
	LATEST_RELEASE_API,
	SETTINGS_ENDPOINT,
	UPDATE_CACHE_KEY,
	UPDATE_DISMISS_KEY_PREFIX,
} from "../lib/identity.js"

const here = dirname(fileURLToPath(import.meta.url))

function localeMessages(loc) {
	const raw = readFileSync(join(here, "..", "locales", `${loc}.json`), "utf8")
	return JSON.parse(raw)
}

test("identity values are consistent with each other", () => {
	assert.equal(EXTENSION_NAME, "ocs-runschedules")
	assert.equal(I18N_PREFIX, "runschedules")
	assert.ok(SETTINGS_ENDPOINT.startsWith(`${I18N_PREFIX}/`))
	assert.ok(GITHUB_REPO_URL.endsWith(EXTENSION_NAME))
	assert.ok(LATEST_RELEASE_API.includes(`/repos/devilAPI/${EXTENSION_NAME}/`))
	assert.ok(UPDATE_CACHE_KEY.startsWith(I18N_PREFIX))
	assert.ok(UPDATE_DISMISS_KEY_PREFIX.startsWith(I18N_PREFIX))
})

test("the i18n prefix matches the locale top-level key in en/fr/de", () => {
	for (const loc of ["en", "fr", "de"]) {
		const messages = localeMessages(loc)
		assert.ok(messages[I18N_PREFIX], `${loc}: missing ${I18N_PREFIX} block`)
	}
})

test("the shared VersionCard key set exists in en/fr/de", () => {
	// Keys components/VersionCard.js requires under the i18n prefix
	// (STYLEGUIDE.md "Version & updates card").
	const required = [
		"version_title",
		"version_installed",
		"version_backend_hint",
		"version_unknown",
		"version_console",
		"version_latest",
		"version_checking",
		"version_check_failed",
		"version_check_now",
		"version_backend_missing",
		"version_mismatch",
		"update_available",
		"version_up_to_date",
		"view_on_github",
		"link_repo",
		"link_releases",
		"tab_settings",
	]
	for (const loc of ["en", "fr", "de"]) {
		const messages = localeMessages(loc)[I18N_PREFIX]
		for (const key of required) {
			assert.ok(
				typeof messages[key] === "string" && messages[key].length > 0,
				`${loc}: missing shared key ${I18N_PREFIX}.${key}`
			)
		}
	}
})
