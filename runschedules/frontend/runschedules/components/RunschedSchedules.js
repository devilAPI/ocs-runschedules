// Schedules tab: every automated action (core + extension-registered) with
// status, recurrence, last execution and a per-row "Run now" button.
//
// Run-now flow: confirmation modal (warns that the run bypasses the
// recurrence, may overlap the normal cron job, and postpones the next
// scheduled run because core updates Scheduler.last_execution) -> POST
// (never retried: a retry could start a second run) -> live status chip
// (pending -> running -> done/failed) via bounded polling -> result panel
// with duration, exit code, detail and the captured output tail.
//
// Buttons are only rendered when the user holds
// runschedules.add_runrequest; the backend enforces it server-side anyway.
import { LatestRequestGate, requestWithRetry } from "../lib/request.js"
import {
	formatDate,
	formatDuration,
	isActiveRun,
	POLL_INTERVAL_MS,
	POLL_MAX_ITERATIONS,
	rowRunState,
	statusChipClass,
} from "../lib/runStatus.js"

export const RUN_PERMISSION = "runschedules_add_runrequest"

export async function createComponent(api) {
	const Alert = api.getComponent("Alert")
	const Loader = api.getComponent("Loader")

	return {
		name: "RunschedSchedules",

		components: { Alert, Loader },

		data() {
			return {
				loading: false,
				errored: false,
				errormsg: null,
				actions: [],
				canRun: false,
				confirmActions: [],
				// confirmation modal state
				showConfirm: false,
				confirmAction: null,
				confirmInput: "",
				confirmBusy: false,
				confirmError: null,
				// "postpone the next scheduled run" toggle, default OFF:
				// off means the worker restores core last_execution after
				// the run so the regular schedule is preserved
				postponeSchedule: false,
				// live runs being polled: actionName -> run id
				activeRuns: {},
				// result panel state
				resultRun: null,
				resultLoading: false,
			}
		},

		computed: {
			confirmRequiresTyping() {
				return (
					this.confirmAction &&
					this.confirmActions.includes(this.confirmAction.name)
				)
			},
			confirmValid() {
				if (!this.confirmAction) return false
				if (this.confirmRequiresTyping) {
					return this.confirmInput === this.confirmAction.name
				}
				return true
			},
		},

		created() {
			this.gate = new LatestRequestGate()
			this.pollTimers = {}
			this.canRun = api.hasPermissions([RUN_PERMISSION])
		},

		beforeUnmount() {
			this.gate.cancel()
			for (const key of Object.keys(this.pollTimers)) {
				clearTimeout(this.pollTimers[key])
			}
			this.pollTimers = {}
		},

		mounted() {
			this.load()
			this.loadSettings()
		},

		methods: {
			formatDuration,
			statusChipClass,
			formatDate(value) {
				return formatDate(value, this.$i18n?.locale)
			},
			rowState(action) {
				return rowRunState(action, this.activeRuns[action.name])
			},
			stateLabel(state) {
				const key = `runschedules.state_${state}`
				const translated = this.$t(key)
				return translated === key ? state : translated
			},

			async load() {
				const token = this.gate.begin()
				this.loading = true
				this.errored = false
				this.errormsg = null
				try {
					const res = await requestWithRetry(
						api.http,
						"runschedules/actions/",
						{ signal: token.signal }
					)
					if (!this.gate.isCurrent(token)) return
					this.actions = res?.data?.results || []
				} catch (e) {
					if (!this.gate.isCurrent(token)) return
					this.errormsg = e?.message || String(e)
					this.errored = true
				} finally {
					if (this.gate.finish(token)) this.loading = false
				}
			},

			// Runner diagnostics (confirm-typing list, concurrency cap).
			// Readable by any authenticated user; failures degrade to defaults.
			async loadSettings() {
				try {
					const res = await api.http.get("runschedules/settings/")
					this.confirmActions = res?.data?.runner?.confirm_actions || []
				} catch (e) {
					this.confirmActions = []
				}
			},

			openConfirm(action) {
				this.confirmAction = action
				this.confirmInput = ""
				this.confirmError = null
				this.postponeSchedule = false // default off on every open
				this.showConfirm = true
			},

			closeConfirm() {
				if (this.confirmBusy) return
				this.showConfirm = false
				this.confirmAction = null
				this.confirmInput = ""
				this.confirmError = null
			},

			async confirmRun() {
				const action = this.confirmAction
				if (!action || !this.confirmValid || this.confirmBusy) return
				this.confirmBusy = true
				this.confirmError = null
				try {
					// NOT retried: a retry could start a second run
					const res = await api.http.post(
						`runschedules/run/${encodeURIComponent(action.name)}/`,
						{
							confirm: action.name,
							postpone: this.postponeSchedule,
						}
					)
					const run = res?.data || null
					this.showConfirm = false
					this.confirmAction = null
					if (run?.id) {
						// Vue 3 proxy reactivity: direct key assignment is reactive
						this.activeRuns[action.name] = run
						this.pollRun(action.name, run.id)
					}
				} catch (e) {
					const status = e?.response?.status
					if (status === 409) {
						this.confirmError = this.$t("runschedules.error_already_running")
					} else if (status === 429) {
						this.confirmError = this.$t("runschedules.error_concurrency_cap")
					} else if (status === 403) {
						this.confirmError = this.$t("runschedules.error_forbidden")
					} else {
						this.confirmError =
							e?.response?.data?.detail || e?.message || String(e)
					}
				} finally {
					this.confirmBusy = false
				}
			},

			// Bounded polling of one run until it reaches a final status.
			pollRun(actionName, runId, iteration = 0) {
				if (this.pollTimers[actionName]) {
					clearTimeout(this.pollTimers[actionName])
				}
				if (iteration >= POLL_MAX_ITERATIONS) {
					this.clearActiveRun(actionName)
					return
				}
				this.pollTimers[actionName] = setTimeout(async () => {
					let run = null
					try {
						const res = await api.http.get(`runschedules/runs/${runId}/`)
						run = res?.data || null
					} catch (e) {
						// transient poll failure: keep polling
					}
					if (run) {
						if (this.activeRuns[actionName]) {
							this.activeRuns[actionName] = run
						}
						if (!isActiveRun(run.status)) {
							this.clearActiveRun(actionName)
							this.resultRun = run
							this.load()
							return
						}
					}
					this.pollRun(actionName, runId, iteration + 1)
				}, POLL_INTERVAL_MS)
			},

			clearActiveRun(actionName) {
				if (this.pollTimers[actionName]) {
					clearTimeout(this.pollTimers[actionName])
					delete this.pollTimers[actionName]
				}
				if (this.activeRuns[actionName]) {
					delete this.activeRuns[actionName]
				}
			},

			closeResult() {
				this.resultRun = null
			},

			// Quick access to the core (native) Automated actions page. A
			// header button fits better than a tab: the native page is a
			// different route with its own content, not a view of this page.
			goToNativePage() {
				this.$router.push("/configurations/automations")
			},
		},

		template: `
			<div>
				<Alert v-if="errored" variant="danger" :message="errormsg" />
				<Loader v-else-if="loading" />

				<div v-else>
					<div class="card mb-3">
						<div class="card-header d-flex justify-content-between align-items-center">
							<span>{{ $t('runschedules.actions_title') }}</span>
							<span class="d-flex gap-2">
								<button
									class="btn btn-sm btn-outline-secondary"
									:title="$t('runschedules.native_page_hint')"
									@click="goToNativePage"
								>
									{{ $t('runschedules.native_page') }}
								</button>
								<button class="btn btn-sm btn-secondary" @click="load">
									{{ $t('runschedules.refresh') }}
								</button>
							</span>
						</div>
						<div class="table-responsive">
							<table class="table table-vcenter card-table">
								<thead>
									<tr>
										<th>{{ $t('runschedules.col_name') }}</th>
										<th>{{ $t('runschedules.col_description') }}</th>
										<th>{{ $t('runschedules.col_status') }}</th>
										<th>{{ $t('runschedules.col_recurrence') }}</th>
										<th>{{ $t('runschedules.col_last_execution') }}</th>
										<th>{{ $t('runschedules.col_last_run') }}</th>
										<th v-if="canRun"></th>
									</tr>
								</thead>
								<tbody>
									<tr v-for="action in actions" :key="action.name">
										<td class="fw-bold">{{ action.name }}</td>
										<td class="text-muted">{{ action.description }}</td>
										<td>
											<span :class="action.active ? 'text-success' : 'text-secondary'">
												{{ action.active ? $t('runschedules.enabled') : $t('runschedules.disabled') }}
											</span>
										</td>
										<td>{{ $t('runschedules.recurrence_' + action.recurrence) }}</td>
										<td>{{ action.last_execution ? formatDate(action.last_execution) : $t('runschedules.never') }}</td>
										<td>
											<span :class="statusChipClass(rowState(action))">
												{{ stateLabel(rowState(action)) }}
											</span>
										</td>
										<td v-if="canRun" class="text-end">
											<button
												class="btn btn-sm btn-outline-primary"
												:disabled="!action.active || rowState(action) === 'locked' || rowState(action) === 'pending' || rowState(action) === 'running'"
												@click.prevent="openConfirm(action)"
											>
												{{ $t('runschedules.run_now') }}
											</button>
										</td>
									</tr>
									<tr v-if="!actions.length">
										<td colspan="7" class="text-muted text-center">
											{{ $t('runschedules.no_actions') }}
										</td>
									</tr>
								</tbody>
							</table>
						</div>
					</div>

					<!-- Result panel: outcome of the last finished run -->
					<div v-if="resultRun" class="card mb-3">
						<div class="card-header d-flex justify-content-between align-items-center">
							<span>
								{{ $t('runschedules.result_title') }}: {{ resultRun.action_name }}
							</span>
							<button class="btn btn-sm btn-secondary" @click="closeResult">
								{{ $t('runschedules.close') }}
							</button>
						</div>
						<div class="card-body">
							<dl class="row mb-2">
								<dt class="col-sm-3">{{ $t('runschedules.col_status') }}</dt>
								<dd class="col-sm-9" :class="statusChipClass(resultRun.status)">
									{{ stateLabel(resultRun.status) }}
								</dd>
								<dt class="col-sm-3">{{ $t('runschedules.result_duration') }}</dt>
								<dd class="col-sm-9">{{ formatDuration(resultRun.duration_seconds) }}</dd>
								<dt class="col-sm-3">{{ $t('runschedules.result_exit_code') }}</dt>
								<dd class="col-sm-9">{{ resultRun.exit_code }}</dd>
								<dt v-if="resultRun.detail" class="col-sm-3">{{ $t('runschedules.result_detail') }}</dt>
								<dd v-if="resultRun.detail" class="col-sm-9">{{ resultRun.detail }}</dd>
							</dl>
							<pre v-if="resultRun.output_tail" class="border rounded p-2 small text-muted runschedules-output">{{ resultRun.output_tail }}</pre>
						</div>
					</div>

					<!-- Confirmation modal -->
					<div v-if="showConfirm" class="modal d-block" tabindex="-1" role="dialog">
						<div class="modal-dialog" role="document">
							<div class="modal-content">
								<div class="modal-header">
									<h5 class="modal-title">{{ $t('runschedules.confirm_title') }}</h5>
									<button type="button" class="btn-close" @click="closeConfirm"></button>
								</div>
								<div class="modal-body">
									<p>{{ $t('runschedules.confirm_body', { name: confirmAction && confirmAction.name }) }}</p>
									<ul class="text-warning small">
										<li>{{ $t('runschedules.confirm_warn_recurrence') }}</li>
										<li>{{ $t('runschedules.confirm_warn_overlap') }}</li>
									</ul>
									<div class="form-check mb-2">
										<input
											id="runschedules-postpone"
											v-model="postponeSchedule"
											class="form-check-input"
											type="checkbox"
										/>
										<label class="form-check-label" for="runschedules-postpone">
											{{ $t('runschedules.confirm_postpone_label') }}
										</label>
										<div class="text-muted small">
											{{ $t('runschedules.confirm_postpone_hint') }}
										</div>
									</div>
									<p v-if="confirmAction && confirmAction.locked" class="text-warning">
										{{ $t('runschedules.confirm_locked') }}
									</p>
									<div v-if="confirmRequiresTyping" class="mb-2">
										<label class="form-label">
											{{ $t('runschedules.confirm_type_name', { name: confirmAction.name }) }}
										</label>
										<input
											v-model="confirmInput"
											type="text"
											class="form-control"
											:placeholder="confirmAction.name"
										/>
									</div>
									<Alert v-if="confirmError" variant="danger" :message="confirmError" />
								</div>
								<div class="modal-footer">
									<button class="btn btn-secondary" :disabled="confirmBusy" @click="closeConfirm">
										{{ $t('runschedules.cancel') }}
									</button>
									<button
										class="btn btn-primary"
										:disabled="!confirmValid || confirmBusy"
										@click="confirmRun"
									>
										{{ confirmBusy ? $t('runschedules.starting') : $t('runschedules.run_now') }}
									</button>
								</div>
							</div>
						</div>
					</div>
					<div v-if="showConfirm" class="modal-backdrop fade show"></div>
				</div>
			</div>
		`,
	}
}
