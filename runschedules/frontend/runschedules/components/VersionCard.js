// SHARED SUITE MODULE — vendored byte-identical in ocs-winupdate-v3,
// ocs-runschedules and ocs-pkgmgr (STYLEGUIDE.md, "Shared modules").
// Extension-specific values come from lib/identity.js; do not edit this
// file per extension. Any change must be applied to all three repos in the
// same change set.
//
// "<plugin name> — Version & updates" card (Settings tab):
// - backend version actually loaded by the server (core extension registry,
//   via the extension's settings endpoint)
// - console bundle version from lib/version.js (kept in step with
//   extension.json by tests/version.test.mjs)
// - latest GitHub release check cached one hour, failing silently offline
// - "Check for updates" button bypassing the cache
// - the two failure-mode hints: backend reports nothing (application server
//   not restarted after deploy) and console/backend differ (half-finished
//   deployment)
//
// Required locale keys under the extension's I18N_PREFIX (identical key
// names in all three extensions, STYLEGUIDE.md "Version & updates card"):
// version_title, version_installed, version_backend_hint, version_unknown,
// version_console, version_latest, version_checking, version_check_failed,
// version_check_now, version_backend_missing, version_mismatch,
// update_available, version_up_to_date, view_on_github, link_repo,
// link_releases.
import { LatestRequestGate, requestWithRetry } from "../lib/request.js"
import { fetchLatestRelease, isNewerVersion } from "../lib/updateCheck.js"
import {
	GITHUB_REPO_URL,
	I18N_PREFIX,
	SETTINGS_ENDPOINT,
} from "../lib/identity.js"
import { CONSOLE_VERSION } from "../lib/version.js"

const P = I18N_PREFIX

export async function createComponent(api) {
	const Alert = api.getComponent("Alert")
	const Loader = api.getComponent("Loader")

	return {
		name: "VersionCard",

		components: { Alert, Loader },

		data() {
			return {
				loading: false,
				errored: false,
				errormsg: null,
				installedVersion: "",
				consoleVersion: CONSOLE_VERSION,
				latestRelease: null,
				updateChecked: false,
				checkingUpdate: false,
			}
		},

		computed: {
			updateAvailable() {
				if (!this.latestRelease || !this.installedVersion) return null
				return isNewerVersion(this.latestRelease.version, this.installedVersion)
					? this.latestRelease
					: null
			},
			backendVersionMissing() {
				return !this.installedVersion
			},
			versionMismatch() {
				return Boolean(
					this.installedVersion &&
						this.installedVersion !== String(this.consoleVersion || "")
				)
			},
			updateInfoMessage() {
				if (this.backendVersionMissing) {
					return this.$t(`${P}.version_backend_missing`, {
						console: this.consoleVersion,
					})
				}
				if (this.versionMismatch) {
					return this.$t(`${P}.version_mismatch`, {
						backend: this.installedVersion,
						console: this.consoleVersion,
					})
				}
				if (!this.updateChecked || this.checkingUpdate) return ""
				if (!this.latestRelease) return this.$t(`${P}.version_check_failed`)
				return this.updateAvailable
					? this.$t(`${P}.update_available`, {
							version: this.latestRelease.version,
							installed: this.installedVersion,
						})
					: this.$t(`${P}.version_up_to_date`)
			},
			updateInfoClass() {
				if (this.backendVersionMissing || this.versionMismatch) return "text-warning"
				if (!this.updateChecked || this.checkingUpdate) return "text-muted"
				if (!this.latestRelease) return "text-warning"
				return this.updateAvailable ? "text-warning" : "text-success"
			},
			repoUrl() {
				return GITHUB_REPO_URL
			},
			releasesUrl() {
				return `${GITHUB_REPO_URL}/releases`
			},
		},

		created() {
			this.gate = new LatestRequestGate()
		},

		beforeUnmount() {
			this.gate.cancel()
		},

		mounted() {
			this.load()
		},

		methods: {
			async load() {
				const token = this.gate.begin()
				this.loading = true
				this.errored = false
				this.errormsg = null
				try {
					const res = await requestWithRetry(
						api.http,
						SETTINGS_ENDPOINT,
						{ signal: token.signal }
					)
					if (!this.gate.isCurrent(token)) return
					const d = res?.data || {}
					this.installedVersion = String(d.installed_version || "")
					// best-effort, cached, never blocks the card
					this.refreshUpdateInfo(false)
				} catch (e) {
					if (!this.gate.isCurrent(token)) return
					this.errormsg = e?.message || String(e)
					this.errored = true
				} finally {
					if (this.gate.finish(token)) this.loading = false
				}
			},

			// Manual checks bypass the 1h cache; a failed check never removes
			// the previously shown release.
			async refreshUpdateInfo(force = true) {
				if (this.checkingUpdate) return
				this.checkingUpdate = true
				try {
					const latest = await fetchLatestRelease({ force })
					if (latest) this.latestRelease = latest
				} catch (e) {
					/* offline / rate limit: keep the previous value */
				} finally {
					this.updateChecked = true
					this.checkingUpdate = false
				}
			},
		},

		template: `
			<div class="card mb-3" :id="'${P}-version-card'">
				<div class="card-header">{{ $t('${P}.version_title') }}</div>
				<div class="card-body">
					<Alert v-if="errored" variant="danger" :message="errormsg" />
					<Loader v-else-if="loading" />
					<template v-else>
						<dl class="row mb-2">
							<dt class="col-sm-4">{{ $t('${P}.version_installed') }}</dt>
							<dd class="col-sm-8">
								{{ installedVersion || $t('${P}.version_unknown') }}
								<span class="text-muted small d-block">{{ $t('${P}.version_backend_hint') }}</span>
							</dd>
							<dt class="col-sm-4">{{ $t('${P}.version_console') }}</dt>
							<dd class="col-sm-8">{{ consoleVersion || $t('${P}.version_unknown') }}</dd>
							<dt class="col-sm-4">{{ $t('${P}.version_latest') }}</dt>
							<dd class="col-sm-8">
								<span v-if="checkingUpdate" class="text-muted">{{ $t('${P}.version_checking') }}</span>
								<span v-else-if="latestRelease">{{ latestRelease.version }}</span>
								<span v-else-if="updateChecked" class="text-warning">{{ $t('${P}.version_check_failed') }}</span>
								<span v-else class="text-muted">{{ $t('${P}.version_unknown') }}</span>
							</dd>
						</dl>
						<p v-if="updateInfoMessage" class="mb-2" :class="updateInfoClass">{{ updateInfoMessage }}</p>
						<div class="d-flex gap-2 flex-wrap align-items-center mb-3">
							<button
								class="btn btn-secondary btn-sm"
								:disabled="checkingUpdate"
								@click="refreshUpdateInfo(true)"
							>
								{{ $t('${P}.version_check_now') }}
							</button>
							<a
								v-if="latestRelease"
								:href="latestRelease.url"
								target="_blank"
								rel="noopener"
							>{{ $t('${P}.view_on_github') }}</a>
						</div>
						<div class="d-flex gap-3 flex-wrap border-top pt-2 mt-2">
							<a :href="repoUrl" target="_blank" rel="noopener">{{ $t('${P}.link_repo') }}</a>
							<a :href="releasesUrl" target="_blank" rel="noopener">{{ $t('${P}.link_releases') }}</a>
						</div>
					</template>
				</div>
			</div>
		`,
	}
}
