// RunSchedules page shell: permission gate, Schedules/History/Settings tabs
// (suite convention: Settings last, STYLEGUIDE.md "Page layout") and the
// dismissible update notice.
//
// Permission model (backend remains authoritative):
// - page + all tabs: runschedules.view_runrequest
// - the "Run now" buttons inside the Schedules tab additionally require
//   runschedules.add_runrequest (checked in RunschedSchedules.js)
// Tabs are filtered per permission with the shared lib/tabPermissions.js
// helpers (winupdate-v3 pattern); a requested ?tab= is honored when
// authorized, otherwise the first authorized tab activates.
// The localStorage permission cache fast path requires the view permission;
// on a cache miss the page re-checks against the authoritative myaccount
// endpoint and refreshes the cache (winupdate convention).
import { LatestRequestGate } from "../lib/request.js"
import { checkForUpdate } from "../lib/updateCheck.js"
import { chooseActiveTab, filterAuthorizedTabs } from "../lib/tabPermissions.js"
import { UPDATE_DISMISS_KEY_PREFIX } from "../lib/identity.js"
import { CONSOLE_VERSION } from "../lib/version.js"

export const PAGE_PERMISSIONS = ["runschedules_view_runrequest"]

// Per-tab permission map (lib/tabPermissions.js contract). All tabs show
// run audit data or runner diagnostics, so all require the view permission;
// the backend re-validates every endpoint anyway.
export const TAB_PERMISSIONS = {
	schedules: ["runschedules_view_runrequest"],
	history: ["runschedules_view_runrequest"],
	settings: ["runschedules_view_runrequest"],
}

export async function createComponent(api) {
	const PageHeader = api.getComponent("PageHeader")
	const Alert = api.getComponent("Alert")
	const Loader = api.getComponent("Loader")

	const SchedulesMod = await api.importModule(
		"/extensions/runschedules/components/RunschedSchedules.js"
	)
	const RunschedSchedules = await SchedulesMod.createComponent(api)
	const HistoryMod = await api.importModule(
		"/extensions/runschedules/components/RunschedHistory.js"
	)
	const RunschedHistory = await HistoryMod.createComponent(api)
	const SettingsMod = await api.importModule(
		"/extensions/runschedules/components/RunschedSettings.js"
	)
	const RunschedSettings = await SettingsMod.createComponent(api)

	const TABS = [
		{ key: "schedules", label: "runschedules.tab_schedules" },
		{ key: "history", label: "runschedules.tab_history" },
		{ key: "settings", label: "runschedules.tab_settings" },
	]

	return {
		name: "RunschedPage",

		components: {
			PageHeader,
			Alert,
			Loader,
			RunschedSchedules,
			RunschedHistory,
			RunschedSettings,
		},

		data() {
			return {
				activeTab: null,
				requestedTab: null,
				visibleTabs: [],
				permissionsLoading: true,
				canView: false,
				errored: false,
				errormsg: null,
				// dismissible update notice (dashboard area of this page)
				updateNotice: null,
			}
		},

		created() {
			this.gate = new LatestRequestGate()
			const wanted = this.$route.query.tab
			if (wanted && TABS.some((t) => t.key === wanted)) {
				this.requestedTab = wanted
			}
			this.checkPermissions()
		},

		beforeUnmount() {
			this.gate.cancel()
		},

		methods: {
			// Best-effort update notice: every failure resolves to null and
			// never breaks the page (offline, rate limit, storage unavailable).
			async checkUpdateNotice() {
				let installed = ""
				try {
					const res = await api.http.get("runschedules/settings/")
					installed = String(res?.data?.installed_version || "")
				} catch (e) {
					installed = ""
				}
				const latest = await checkForUpdate(installed || CONSOLE_VERSION)
				if (!latest) return
				let dismissed = false
				try {
					dismissed =
						typeof localStorage !== "undefined" &&
						localStorage.getItem(UPDATE_DISMISS_KEY_PREFIX + latest.version) === "1"
				} catch (e) {
					dismissed = false
				}
				if (!dismissed) this.updateNotice = latest
			},

			dismissUpdateNotice() {
				const version = this.updateNotice?.version
				this.updateNotice = null
				if (!version) return
				try {
					if (typeof localStorage !== "undefined") {
						localStorage.setItem(UPDATE_DISMISS_KEY_PREFIX + version, "1")
					}
				} catch (e) {
					/* storage unavailable: ignore */
				}
			},

			applyPermissions(granted) {
				const set = granted instanceof Set ? granted : new Set(granted || [])
				if (!PAGE_PERMISSIONS.every((p) => set.has(p))) {
					this.canView = false
					this.visibleTabs = []
					this.activeTab = null
					this.errormsg = this.$t("message.dont_have_right_to_see")
					this.errored = true
					return
				}
				this.canView = true
				this.errored = false
				this.errormsg = null
				this.visibleTabs = filterAuthorizedTabs(TABS, set, TAB_PERMISSIONS)
				this.activeTab = chooseActiveTab(this.visibleTabs, this.requestedTab)
			},

			async checkPermissions() {
				if (api.hasPermissions(PAGE_PERMISSIONS)) {
					this.applyPermissions(new Set(PAGE_PERMISSIONS))
					this.permissionsLoading = false
					this.checkUpdateNotice()
					return
				}
				const token = this.gate.begin()
				try {
					const account = await api.http.get("myaccount/", {
						signal: token.signal,
					})
					if (!this.gate.isCurrent(token)) return
					const perms = new Set(account?.data?.full_permissions || [])
					if (typeof localStorage !== "undefined") {
						try {
							localStorage.setItem("permissions", [...perms].join(","))
						} catch (e) {
							/* storage unavailable: ignore */
						}
					}
					this.applyPermissions(perms)
				} catch (e) {
					if (!this.gate.isCurrent(token)) return
					this.canView = false
					this.errormsg =
						e?.response?.status === 403
							? this.$t("message.dont_have_right_to_see")
							: e?.message || String(e)
					this.errored = true
				} finally {
					if (this.gate.finish(token)) {
						this.permissionsLoading = false
					}
				}
				if (this.canView) this.checkUpdateNotice()
			},
		},

		template: `
			<div id="runschedules-page" class="container-xl">
				<PageHeader :page-title="$t('runschedules.page_title')" />
				<div class="page-body runschedules-page">
					<Loader v-if="permissionsLoading" />
					<Alert v-else-if="errored" variant="danger" :message="errormsg" />
					<template v-else-if="canView">
						<div
							v-if="updateNotice"
							class="alert alert-info alert-dismissible d-flex align-items-center"
							role="alert"
						>
							<span class="flex-fill">
								{{ $t('runschedules.update_notice', { version: updateNotice.version }) }}
								<a :href="updateNotice.url" target="_blank" rel="noopener">
									{{ $t('runschedules.view_on_github') }}
								</a>
							</span>
							<button
								type="button"
								class="btn-close"
								:aria-label="$t('runschedules.dismiss')"
								@click="dismissUpdateNotice"
							></button>
						</div>
						<ul class="nav nav-tabs mb-3">
							<li v-for="tab in visibleTabs" :key="tab.key" class="nav-item">
								<a
									class="nav-link"
									:class="{ active: activeTab === tab.key }"
									href="#"
									@click.prevent="activeTab = tab.key"
								>
									{{ $t(tab.label) }}
								</a>
							</li>
						</ul>
						<RunschedSchedules v-if="activeTab === 'schedules'" />
						<RunschedHistory v-else-if="activeTab === 'history'" />
						<RunschedSettings v-else-if="activeTab === 'settings'" />
					</template>
				</div>
			</div>
		`,
	}
}
