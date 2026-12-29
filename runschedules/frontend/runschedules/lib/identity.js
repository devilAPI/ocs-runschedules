// Extension identity for the SHARED suite modules (see STYLEGUIDE.md).
//
// Suite rule: lib/updateCheck.js, lib/tabPermissions.js and
// components/VersionCard.js are vendored BYTE-IDENTICAL in all three
// extensions (ocs-winupdate-v3, ocs-runschedules, ocs-pkgmgr). This file is
// the ONLY place where an extension declares what makes it distinct, so the
// shared modules can stay identical:
// - I18N_PREFIX:          top-level key of this extension's locale messages
// - SETTINGS_ENDPOINT:    backend endpoint returning { installed_version, ... }
// - GITHUB_REPO_URL / LATEST_RELEASE_API / UPDATE_CACHE_KEY /
//   UPDATE_DISMISS_KEY_PREFIX: this extension's own update channels
//
// Any change to a shared module must be applied to all three repos in the
// same change set (STYLEGUIDE.md, "Shared modules").
export const EXTENSION_NAME = "ocs-runschedules"
export const I18N_PREFIX = "runschedules"
export const SETTINGS_ENDPOINT = "runschedules/settings/"
export const GITHUB_REPO_URL = "https://github.com/devilAPI/ocs-runschedules"
export const LATEST_RELEASE_API =
	"https://api.github.com/repos/devilAPI/ocs-runschedules/releases/latest"
export const UPDATE_CACHE_KEY = "runschedules_latest_release"
export const UPDATE_DISMISS_KEY_PREFIX = "runschedules_update_dismissed_"
