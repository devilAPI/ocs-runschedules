// "ocs-runschedules — Version & updates" card, at the bottom of the
// Schedules page.
//
// Ported from ocs-winupdate-v3's Settings tab version card (same updater
// logic): backend version actually loaded by the server (core extension
// registry), console bundle version from lib/version.js (kept in step with
// extension.json by tests/version.test.mjs), latest GitHub release check
// cached one hour and failing silently offline, a "Check for updates"
// button bypassing the cache, and the two failure-mode hints:
// - backend reports nothing (application server not restarted after deploy)
// - console and backend differ (half-finished deployment)
//
// The card also surfaces the runner diagnostics (concurrency cap, lock
// stale threshold, confirm-typing actions) an operator needs to explain
// "why was my run refused".
import { LatestRequestGate, requestWithRetry } from "../lib/request.js"
import { fetchLatestRelease, isNewerVersion, GITHUB_REPO_URL } from "../lib/updateCheck.js"
import { CONSOLE_VERSION } from "../lib/version.js"

export async function createComponent(api) {
	const Alert = api.getComponent("Alert")
	const Loader = api.getComponent("Loader")

	return {
		name: "RunschedVersionCard",

		components: { Alert, Loader },

		data() {
			return {
				loading: false,
				errored: false,
				errormsg: null,
				installedVersion: "",
				consoleVersion: CONSOLE_VERSION,
				runner: {},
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
					return this.$t("runschedules.version_backend_missing", {
						console: this.consoleVersion,
					})
				}
				if (this.versionMismatch) {
					return this.$t("runschedules.version_mismatch", {
						backend: this.installedVersion,
						console: this.consoleVersion,
					})
				}
				if (!this.updateChecked || this.checkingUpdate) return ""
				if (!this.latestRelease) return this.$t("runschedules.version_check_failed")
				return this.updateAvailable
					? this.$t("runschedules.update_available", {
							version: this.latestRelease.version,
							installed: this.installedVersion,
						})
					: this.$t("runschedules.version_up_to_date")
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
						"runschedules/settings/",
						{ signal: token.signal }
					)
					if (!this.gate.isCurrent(token)) return
					const d = res?.data || {}
					this.installedVersion = String(d.installed_version || "")
					this.runner = d.runner || {}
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

			orUnknown(value) {
				if (value === null || value === undefined || value === "") {
					return this.$t("runschedules.version_unknown")
				}
				return String(value)
			},
		},

		template: `
			<div class="card mb-3" id="runschedules-version-card">
				<div class="card-header">{{ $t('runschedules.version_title') }}</div>
				<div class="card-body">
					<Alert v-if="errored" variant="danger" :message="errormsg" />
					<Loader v-else-if="loading" />
					<template v-else>
						<dl class="row mb-2">
							<dt class="col-sm-4">{{ $t('runschedules.version_installed') }}</dt>
							<dd class="col-sm-8">
								{{ installedVersion || $t('runschedules.version_unknown') }}
								<span class="text-muted small d-block">{{ $t('runschedules.version_backend_hint') }}</span>
							</dd>
							<dt class="col-sm-4">{{ $t('runschedules.version_console') }}</dt>
							<dd class="col-sm-8">{{ consoleVersion || $t('runschedules.version_unknown') }}</dd>
							<dt class="col-sm-4">{{ $t('runschedules.version_latest') }}</dt>
							<dd class="col-sm-8">
								<span v-if="checkingUpdate" class="text-muted">{{ $t('runschedules.version_checking') }}</span>
								<span v-else-if="latestRelease">{{ latestRelease.version }}</span>
								<span v-else-if="updateChecked" class="text-warning">{{ $t('runschedules.version_check_failed') }}</span>
								<span v-else class="text-muted">{{ $t('runschedules.version_unknown') }}</span>
							</dd>
						</dl>
						<p v-if="updateInfoMessage" class="mb-2" :class="updateInfoClass">{{ updateInfoMessage }}</p>
						<div class="d-flex gap-2 flex-wrap align-items-center mb-3">
							<button
								class="btn btn-secondary btn-sm"
								:disabled="checkingUpdate"
								@click="refreshUpdateInfo(true)"
							>
								{{ $t('runschedules.version_check_now') }}
							</button>
							<a
								v-if="latestRelease"
								:href="latestRelease.url"
								target="_blank"
								rel="noopener"
							>{{ $t('runschedules.view_on_github') }}</a>
						</div>

						<div class="border-top pt-2">
							<div class="text-muted small mb-1">{{ $t('runschedules.runner_title') }}</div>
							<dl class="row mb-0 small">
								<dt class="col-sm-4">{{ $t('runschedules.runner_max_concurrent') }}</dt>
								<dd class="col-sm-8">{{ orUnknown(runner.max_concurrent) }}</dd>
								<dt class="col-sm-4">{{ $t('runschedules.runner_lock_stale') }}</dt>
								<dd class="col-sm-8">{{ orUnknown(runner.lock_stale_seconds) }}</dd>
								<dt class="col-sm-4">{{ $t('runschedules.runner_confirm_actions') }}</dt>
								<dd class="col-sm-8">
									{{ (runner.confirm_actions && runner.confirm_actions.length) ? runner.confirm_actions.join(', ') : $t('runschedules.runner_confirm_none') }}
								</dd>
							</dl>
						</div>

						<div class="d-flex gap-3 flex-wrap border-top pt-2 mt-2">
							<a :href="repoUrl" target="_blank" rel="noopener">{{ $t('runschedules.link_repo') }}</a>
							<a :href="releasesUrl" target="_blank" rel="noopener">{{ $t('runschedules.link_releases') }}</a>
						</div>
					</template>
				</div>
			</div>
		`,
	}
}
