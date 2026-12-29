// History tab: audit trail of manual runs with filters (action, status,
// user) and a detail drawer showing duration, exit code, detail and the
// captured output tail.
//
// Responses are bounded server-side (limit/offset, max 200); the list
// serializer never includes the output tail — it is fetched only for the
// opened run.
import { LatestRequestGate, requestWithRetry } from "../lib/request.js"
import { formatDate, formatDuration, statusChipClass } from "../lib/runStatus.js"

const PAGE_SIZE = 50

export async function createComponent(api) {
	const Alert = api.getComponent("Alert")
	const Loader = api.getComponent("Loader")

	return {
		name: "RunschedHistory",

		components: { Alert, Loader },

		data() {
			return {
				loading: false,
				errored: false,
				errormsg: null,
				runs: [],
				count: 0,
				offset: 0,
				filterAction: "",
				filterStatus: "",
				filterUser: "",
				actions: [],
				// detail drawer
				detailRun: null,
				detailLoading: false,
				detailError: null,
			}
		},

		computed: {
			totalPages() {
				return Math.max(1, Math.ceil(this.count / PAGE_SIZE))
			},
			currentPage() {
				return Math.floor(this.offset / PAGE_SIZE) + 1
			},
		},

		created() {
			this.gate = new LatestRequestGate()
		},

		beforeUnmount() {
			this.gate.cancel()
		},

		mounted() {
			this.loadActions()
			this.load()
		},

		methods: {
			formatDuration,
			statusChipClass,
			formatDate(value) {
				return formatDate(value, this.$i18n?.locale)
			},

			async loadActions() {
				try {
					const res = await api.http.get("runschedules/actions/")
					this.actions = (res?.data?.results || []).map((a) => a.name)
				} catch (e) {
					this.actions = []
				}
			},

			buildParams() {
				const params = { limit: PAGE_SIZE, offset: this.offset }
				if (this.filterAction) params.action = this.filterAction
				if (this.filterStatus) params.status = this.filterStatus
				if (this.filterUser) params.user = this.filterUser
				return params
			},

			async load() {
				const token = this.gate.begin()
				this.loading = true
				this.errored = false
				this.errormsg = null
				try {
					const res = await requestWithRetry(
						api.http,
						"runschedules/runs/",
						{ params: this.buildParams(), signal: token.signal }
					)
					if (!this.gate.isCurrent(token)) return
					this.runs = res?.data?.results || []
					this.count = res?.data?.count || 0
				} catch (e) {
					if (!this.gate.isCurrent(token)) return
					this.errormsg = e?.message || String(e)
					this.errored = true
				} finally {
					if (this.gate.finish(token)) this.loading = false
				}
			},

			applyFilters() {
				this.offset = 0
				this.load()
			},

			goToPage(page) {
				const clamped = Math.min(Math.max(1, page), this.totalPages)
				this.offset = (clamped - 1) * PAGE_SIZE
				this.load()
			},

			async openDetail(run) {
				this.detailRun = run
				this.detailError = null
				this.detailLoading = true
				try {
					const res = await api.http.get(`runschedules/runs/${run.id}/`)
					this.detailRun = res?.data || run
				} catch (e) {
					this.detailError = e?.message || String(e)
				} finally {
					this.detailLoading = false
				}
			},

			closeDetail() {
				this.detailRun = null
				this.detailError = null
			},
		},

		template: `
			<div>
				<div class="card mb-3">
					<div class="card-header">{{ $t('runschedules.history_title') }}</div>
					<div class="card-body border-bottom">
						<div class="row g-2">
							<div class="col-auto">
								<select v-model="filterAction" class="form-select form-select-sm" @change="applyFilters">
									<option value="">{{ $t('runschedules.filter_all_actions') }}</option>
									<option v-for="name in actions" :key="name" :value="name">{{ name }}</option>
								</select>
							</div>
							<div class="col-auto">
								<select v-model="filterStatus" class="form-select form-select-sm" @change="applyFilters">
									<option value="">{{ $t('runschedules.filter_all_statuses') }}</option>
									<option v-for="s in ['pending','running','done','failed','skipped']" :key="s" :value="s">
										{{ $t('runschedules.state_' + s) }}
									</option>
								</select>
							</div>
							<div class="col-auto">
								<input
									v-model="filterUser"
									type="text"
									class="form-control form-control-sm"
									:placeholder="$t('runschedules.filter_user')"
									@keyup.enter="applyFilters"
								/>
							</div>
							<div class="col-auto">
								<button class="btn btn-sm btn-secondary" @click="applyFilters">
									{{ $t('runschedules.filter_apply') }}
								</button>
							</div>
						</div>
					</div>

					<Alert v-if="errored" variant="danger" :message="errormsg" />
					<Loader v-else-if="loading" />

					<div v-else class="table-responsive">
						<table class="table table-vcenter card-table">
							<thead>
								<tr>
									<th>{{ $t('runschedules.col_when') }}</th>
									<th>{{ $t('runschedules.col_name') }}</th>
									<th>{{ $t('runschedules.col_user') }}</th>
									<th>{{ $t('runschedules.col_status') }}</th>
									<th>{{ $t('runschedules.result_duration') }}</th>
									<th>{{ $t('runschedules.result_exit_code') }}</th>
									<th></th>
								</tr>
							</thead>
							<tbody>
								<tr v-for="run in runs" :key="run.id">
									<td>{{ formatDate(run.created_at) }}</td>
									<td class="fw-bold">{{ run.action_name }}</td>
									<td>{{ run.requested_by_name || $t('runschedules.unknown_user') }}</td>
									<td :class="statusChipClass(run.status)">{{ $t('runschedules.state_' + run.status) }}</td>
									<td>{{ formatDuration(run.duration_seconds) }}</td>
									<td>{{ run.exit_code }}</td>
									<td class="text-end">
										<button class="btn btn-sm btn-outline-secondary" @click="openDetail(run)">
											{{ $t('runschedules.details') }}
										</button>
									</td>
								</tr>
								<tr v-if="!runs.length">
									<td colspan="7" class="text-muted text-center">
										{{ $t('runschedules.no_runs') }}
									</td>
								</tr>
							</tbody>
						</table>
					</div>

					<div v-if="count > 0" class="card-footer d-flex align-items-center justify-content-between">
						<span class="text-muted small">
							{{ $t('runschedules.page_x_of_y', { page: currentPage, total: totalPages, count: count }) }}
						</span>
						<div class="btn-group">
							<button
								class="btn btn-sm btn-secondary"
								:disabled="currentPage <= 1"
								@click="goToPage(currentPage - 1)"
							>
								{{ $t('runschedules.prev') }}
							</button>
							<button
								class="btn btn-sm btn-secondary"
								:disabled="currentPage >= totalPages"
								@click="goToPage(currentPage + 1)"
							>
								{{ $t('runschedules.next') }}
							</button>
						</div>
					</div>
				</div>

				<!-- Detail drawer -->
				<div v-if="detailRun" class="card mb-3">
					<div class="card-header d-flex justify-content-between align-items-center">
						<span>{{ $t('runschedules.detail_title') }} #{{ detailRun.id }}: {{ detailRun.action_name }}</span>
						<button class="btn btn-sm btn-secondary" @click="closeDetail">
							{{ $t('runschedules.close') }}
						</button>
					</div>
					<div class="card-body">
						<Loader v-if="detailLoading" />
						<Alert v-else-if="detailError" variant="danger" :message="detailError" />
						<template v-else>
							<dl class="row mb-2">
								<dt class="col-sm-3">{{ $t('runschedules.col_user') }}</dt>
								<dd class="col-sm-9">{{ detailRun.requested_by_name || $t('runschedules.unknown_user') }}</dd>
								<dt class="col-sm-3">{{ $t('runschedules.col_when') }}</dt>
								<dd class="col-sm-9">{{ formatDate(detailRun.created_at) }}</dd>
								<dt class="col-sm-3">{{ $t('runschedules.col_status') }}</dt>
								<dd class="col-sm-9" :class="statusChipClass(detailRun.status)">
									{{ $t('runschedules.state_' + detailRun.status) }}
								</dd>
								<dt class="col-sm-3">{{ $t('runschedules.result_duration') }}</dt>
								<dd class="col-sm-9">{{ formatDuration(detailRun.duration_seconds) }}</dd>
								<dt class="col-sm-3">{{ $t('runschedules.result_exit_code') }}</dt>
								<dd class="col-sm-9">{{ detailRun.exit_code }}</dd>
								<dt v-if="detailRun.detail" class="col-sm-3">{{ $t('runschedules.result_detail') }}</dt>
								<dd v-if="detailRun.detail" class="col-sm-9">{{ detailRun.detail }}</dd>
							</dl>
							<pre v-if="detailRun.output_tail" class="border rounded p-2 small text-muted runschedules-output">{{ detailRun.output_tail }}</pre>
							<div v-else class="text-muted small">{{ $t('runschedules.no_output') }}</div>
						</template>
					</div>
				</div>
			</div>
		`,
	}
}
