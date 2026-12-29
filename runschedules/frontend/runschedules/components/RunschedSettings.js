// RunSchedules Settings tab (suite convention: every extension page ends
// with a Settings tab — Dashboard → data tables → actions/jobs → Settings,
// STYLEGUIDE.md "Page layout").
//
// Layout matches the suite pattern (winupdate-v3 reference): the shared
// "Version & updates" card (components/VersionCard.js, vendored identical
// across the suite) plus an extension-specific diagnostics card. Here the
// diagnostics card surfaces the runner knobs (concurrency cap, lock stale
// threshold, confirm-typing actions) an operator needs to explain
// "why was my run refused".
import { LatestRequestGate, requestWithRetry } from "../lib/request.js"
import { SETTINGS_ENDPOINT } from "../lib/identity.js"

export async function createComponent(api) {
	const Alert = api.getComponent("Alert")
	const Loader = api.getComponent("Loader")
	const VersionMod = await api.importModule(
		"/extensions/runschedules/components/VersionCard.js"
	)
	const VersionCard = await VersionMod.createComponent(api)

	return {
		name: "RunschedSettings",

		components: { Alert, Loader, VersionCard },

		data() {
			return {
				loading: false,
				errored: false,
				errormsg: null,
				runner: {},
			}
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
					this.runner = res?.data?.runner || {}
				} catch (e) {
					if (!this.gate.isCurrent(token)) return
					this.errormsg = e?.message || String(e)
					this.errored = true
				} finally {
					if (this.gate.finish(token)) this.loading = false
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
			<div>
				<VersionCard />
				<div class="card mb-3">
					<div class="card-header">{{ $t('runschedules.runner_title') }}</div>
					<div class="card-body">
						<Alert v-if="errored" variant="danger" :message="errormsg" />
						<Loader v-else-if="loading" />
						<dl v-else class="row mb-0 small">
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
				</div>
			</div>
		`,
	}
}
