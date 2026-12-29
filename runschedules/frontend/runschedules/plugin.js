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
			// Retain the raw messages: the core-page button (DOM mount) has
			// no access to the Vue i18n instance, so it translates through
			// these directly (review finding: hardcoded English labels).
			const localeMessages = {}
			const loadLocale = async (loc) => {
				const response = await fetch(
					api.withBase(`extensions/runschedules/locales/${loc}.json`)
				)
				if (!response.ok) throw new Error(`HTTP ${response.status}`)
				const messages = await response.json()
				localeMessages[loc] = messages
				api.mergeI18n(loc, messages)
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
				// Active console locale (the core persists it in
				// localStorage 'locale'); fall back to the browser language,
				// then English.
				const activeLocale = (() => {
					try {
						const stored = localStorage.getItem("locale")
						if (stored) return stored.slice(0, 2).toLowerCase()
					} catch (e) {
						/* storage unavailable */
					}
					const nav =
						typeof navigator !== "undefined" ? navigator.language : "en"
					return String(nav || "en").slice(0, 2).toLowerCase()
				})()
				const messages =
					localeMessages[activeLocale] || localeMessages.en || {}
				const t = (key, params) => {
					const value = key
						.split(".")
						.reduce((o, k) => (o == null ? undefined : o[k]), messages)
					let text = typeof value === "string" ? value : key
					if (params) {
						for (const [k, v] of Object.entries(params)) {
							text = text.split(`{${k}}`).join(String(v))
						}
					}
					return text
				}
				buttonMod.installCorePageButton({
					window: window,
					document: document,
					http: api.http,
					labels: {
						idle: t("runschedules.run_now"),
						pending: "…",
						running: "…",
						done: "✓",
						failed: "✗",
						skipped: "−",
						locked: "🔒",
					},
					confirmFn: (name) =>
						window.confirm(t("runschedules.core_page_confirm", { name })),
					onError: (e) => {
						const status = e?.response?.status
						const detail = e?.response?.data?.detail
						window.alert(
							status === 409
								? t("runschedules.error_already_running")
								: status === 429
									? t("runschedules.error_concurrency_cap")
									: t("runschedules.error_start_failed", {
											detail: detail || e?.message || String(e),
										})
						)
					},
				})
			}
		},
	}
})()
