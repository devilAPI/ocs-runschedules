// RunSchedules extension entry point.
// The core loader fetches this file with a classic <script> tag and calls
// register(api) once the extension is enabled (see src/extensions/loader.js),
// so this file stays an IIFE without static imports; modules are loaded
// through api.importModule (dynamic import).
;(() => {
	window.OCS_EXTENSIONS = window.OCS_EXTENSIONS || {}

	window.OCS_EXTENSIONS["runschedules"] = {
		async register(api) {
			const locales = ["en", "fr", "de"]
			const loadLocale = async (loc) => {
				const response = await fetch(
					api.withBase(`extensions/runschedules/locales/${loc}.json`)
				)
				if (!response.ok) throw new Error(`HTTP ${response.status}`)
				api.mergeI18n(loc, await response.json())
			}
			// One bounded retry per locale: a transient fetch failure must
			// not leave raw i18n keys in the menu for the whole session.
			const loadLocaleWithRetry = async (loc) => {
				try {
					await loadLocale(loc)
				} catch (e) {
					await new Promise((resolve) => setTimeout(resolve, 1000))
					await loadLocale(loc)
				}
			}
			await Promise.all(
				locales.map(async (loc) => {
					try {
						await loadLocaleWithRetry(loc)
					} catch (e) {
						console.error(`[runschedules] failed to load ${loc} locale:`, e)
					}
				})
			)

			const AppLayout = api.getComponent("AppLayout")

			// Complete every failure-prone import before changing core registries.
			const pageMod = await api.importModule(
				"/extensions/runschedules/components/RunschedPage.js"
			)
			const RunschedPage = await pageMod.createComponent(api)

			api.addRoute({
				path: "/runschedules",
				name: "RunschedPage",
				component: RunschedPage,
				meta: { layout: AppLayout, requireAuth: true },
			})

			// Menu entry is permission-gated: only users holding the view
			// permission see it (the page re-checks authoritatively anyway).
			if (api.hasPermissions(["runschedules_view_runrequest"])) {
				api.addMenuItem({
					type: "header",
					index: "runschedules",
					headerKey: "runschedules.menu_title",
					link: "/runschedules",
					route: "RunschedPage",
					// must be part of the core's registered icon set
					// (src/main.js library.add) or it renders nothing
					icon: "clock-rotate-left",
				})
			}

			// "Run now" buttons on the CORE Automated actions page
			// (runtime DOM mount, no core file modified; see
			// lib/corePageButton.js and docs/FINDINGS.md §4). Only installed
			// for users allowed to trigger runs.
			if (api.hasPermissions(["runschedules_add_runrequest"])) {
				const buttonMod = await api.importModule(
					"/extensions/runschedules/lib/corePageButton.js"
				)
				buttonMod.installCorePageButton({
					window: window,
					document: document,
					http: api.http,
					labels: {
						idle: "Run now",
						pending: "…",
						running: "…",
						done: "✓",
						failed: "✗",
						skipped: "−",
						locked: "🔒",
					},
					confirmFn: (name) =>
						window.confirm(
							`Run "${name}" now?\n\n` +
								"This bypasses the configured recurrence and may overlap " +
								"the normal cron job. By default the core last_execution " +
								"timestamp is restored afterwards, so the next scheduled " +
								"run is NOT postponed (toggle available on the " +
								"RunSchedules page)."
						),
					onError: (e) => {
						const status = e?.response?.status
						const detail = e?.response?.data?.detail
						window.alert(
							status === 409
								? "This action is already running."
								: status === 429
									? "Global concurrency cap reached."
									: `Run failed to start: ${detail || e?.message || e}`
						)
					},
				})
			}
		},
	}
})()
