// Confirmation modal for the core-page "Run now" button.
//
// Mirrors the plugin Schedules page modal (review request: the native
// page's button must open the SAME popup): same bootstrap classes, same
// i18n keys, same fields (recurrence/overlap warnings, postpone toggle
// default OFF, typed confirmation for destructive actions, inline error
// display) and the same POST contract ({confirm, postpone}).
//
// Extension JS cannot mount Vue components outside the console app's
// component tree, so the modal is built with plain DOM using the same
// markup classes and translation keys as the Vue modal in
// components/RunschedSchedules.js. Both sides share the endpoint contract
// and the translation keys, which is what keeps the two popups identical
// for the operator.
//
// openRunConfirmModal(ctx) -> { close() }
// ctx: {
//   document, window, t(key, params),       // translator (plugin.js)
//   actionName, confirmRequired, locked,    // action context
//   onSubmit({postpone, confirm}) -> Promise<run>   // rejects with Error(message)
//   onSuccess(run), onClose()               // optional hooks
// }

export const MODAL_CLASS = "runschedules-core-modal"
export const SUBMIT_CLASS = "runschedules-core-submit"
export const CANCEL_CLASS = "runschedules-core-cancel"
export const ERROR_CLASS = "runschedules-core-error"
export const POSTPONE_ID = "runschedules-core-postpone"
export const CONFIRM_INPUT_ID = "runschedules-core-confirm-input"

export function openRunConfirmModal(ctx) {
	const {
		document: doc,
		window: win,
		t,
		actionName,
		confirmRequired = false,
		locked = false,
		onSubmit,
		onSuccess = () => {},
		onClose = () => {},
	} = ctx

	const parent = doc.body || doc.documentElement || doc
	let closed = false
	let busy = false

	const el = (tag, className, text) => {
		const node = doc.createElement(tag)
		if (className) node.className = className
		if (text !== undefined) node.textContent = text
		return node
	}

	// ---- backdrop + dialog -------------------------------------------------
	const backdrop = el("div", "modal-backdrop fade show")
	const modal = el("div", `modal d-block ${MODAL_CLASS}`)
	modal.setAttribute("role", "dialog")
	modal.setAttribute("tabindex", "-1")
	const dialog = el("div", "modal-dialog")
	const content = el("div", "modal-content")
	modal.appendChild(dialog)
	dialog.appendChild(content)

	// header
	const header = el("div", "modal-header")
	header.appendChild(el("h5", "modal-title", t("runschedules.confirm_title")))
	const closeX = el("button", "btn-close")
	closeX.type = "button"
	closeX.setAttribute("aria-label", t("runschedules.close"))
	header.appendChild(closeX)
	content.appendChild(header)

	// body
	const body = el("div", "modal-body")
	body.appendChild(
		el("p", "", t("runschedules.confirm_body", { name: actionName }))
	)
	const warnings = el("ul", "text-warning small")
	warnings.appendChild(el("li", "", t("runschedules.confirm_warn_recurrence")))
	warnings.appendChild(el("li", "", t("runschedules.confirm_warn_overlap")))
	body.appendChild(warnings)
	if (locked) {
		body.appendChild(el("p", "text-warning", t("runschedules.confirm_locked")))
	}

	// postpone toggle — default OFF, exactly like the plugin modal
	const checkWrap = el("div", "form-check mb-2")
	const postpone = el("input", "form-check-input")
	postpone.type = "checkbox"
	postpone.id = POSTPONE_ID
	postpone.checked = false
	const postponeLabel = el(
		"label",
		"form-check-label",
		t("runschedules.confirm_postpone_label")
	)
	postponeLabel.setAttribute("for", POSTPONE_ID)
	checkWrap.appendChild(postpone)
	checkWrap.appendChild(postponeLabel)
	checkWrap.appendChild(
		el("div", "text-muted small", t("runschedules.confirm_postpone_hint"))
	)
	body.appendChild(checkWrap)

	// typed confirmation for destructive actions
	let confirmInput = null
	if (confirmRequired) {
		const wrap = el("div", "mb-2")
		wrap.appendChild(
			el(
				"label",
				"form-label",
				t("runschedules.confirm_type_name", { name: actionName })
			)
		)
		confirmInput = el("input", "form-control")
		confirmInput.type = "text"
		confirmInput.id = CONFIRM_INPUT_ID
		confirmInput.setAttribute("placeholder", actionName)
		wrap.appendChild(confirmInput)
		body.appendChild(wrap)
	}

	// inline error (hidden until a submit fails; the modal stays open,
	// exactly like the plugin modal)
	const errorBox = el("div", `alert alert-danger d-none ${ERROR_CLASS}`)
	body.appendChild(errorBox)
	content.appendChild(body)

	// footer
	const footer = el("div", "modal-footer")
	const cancelBtn = el("button", `btn btn-secondary ${CANCEL_CLASS}`, t("runschedules.cancel"))
	cancelBtn.type = "button"
	const submitBtn = el("button", `btn btn-primary ${SUBMIT_CLASS}`, t("runschedules.run_now"))
	submitBtn.type = "button"
	footer.appendChild(cancelBtn)
	footer.appendChild(submitBtn)
	content.appendChild(footer)

	parent.appendChild(backdrop)
	parent.appendChild(modal)

	// ---- behavior ----------------------------------------------------------
	const close = () => {
		if (closed) return
		closed = true
		modal.remove()
		backdrop.remove()
		onClose()
	}

	const showError = (message) => {
		errorBox.textContent = message
		errorBox.className = `alert alert-danger ${ERROR_CLASS}`
	}

	const valid = () =>
		!confirmRequired || (confirmInput && confirmInput.value === actionName)

	const refreshSubmitState = () => {
		submitBtn.disabled = busy || !valid()
	}

	if (confirmInput) {
		confirmInput.addEventListener("input", refreshSubmitState)
	}
	refreshSubmitState()

	closeX.addEventListener("click", close)
	cancelBtn.addEventListener("click", () => {
		if (!busy) close()
	})

	submitBtn.addEventListener("click", async () => {
		if (busy || !valid()) return
		busy = true
		refreshSubmitState()
		cancelBtn.disabled = true
		submitBtn.textContent = t("runschedules.starting")
		errorBox.className = `alert alert-danger d-none ${ERROR_CLASS}`
		try {
			const run = await onSubmit({
				postpone: !!postpone.checked,
				confirm: confirmInput ? confirmInput.value : actionName,
			})
			close()
			onSuccess(run)
		} catch (e) {
			// keep the modal open with the error inline (plugin behavior)
			showError(e?.message || String(e))
		} finally {
			busy = false
			cancelBtn.disabled = false
			submitBtn.textContent = t("runschedules.run_now")
			refreshSubmitState()
		}
	})

	return { close, modal, submitBtn, cancelBtn, postpone, confirmInput, errorBox }
}
