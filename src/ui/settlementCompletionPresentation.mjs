import {iconSvg} from "../uiIcons.mjs";
const receiptCleanups = new WeakMap();

// Transient presentation only: the payment handler owns persistence and ACK.
export function playTransferReceiptCelebration(root, transferId) {
  const doc = root?.ownerDocument;
  const view = doc?.defaultView;
  if (!doc?.body || doc.hidden ||
      doc.documentElement.classList.contains("accessibility-reduced-motion") ||
      view?.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return null;
  const completion = root.querySelector(".settlement-celebration-dialog .settlement-celebration-mark");
  if (!completion && root.querySelector(".important-action-dialog, .event-modal, .expense-modal, .event-status-menu")) return null;
  const row = [...root.querySelectorAll(".transfer-row[data-transfer-id]")]
    .find(item => item.dataset.transferId === transferId);
  const target = completion || row?.querySelector(".transfer-action-buttons button") || row;
  if (!target) return null;
  receiptCleanups.get(doc)?.();
  const layer = doc.createElement("div");
  layer.className = "payment-receipt-feedback" + (completion ? " is-completion" : "");
  layer.setAttribute("aria-hidden", "true");
  // Render can restore scroll and the completion dialog can still be moving.
  // Follow that live control only for this short effect, then release the frame.
  let frame;
  const position = () => {
    const box = target.getBoundingClientRect();
    const width = view.innerWidth, height = view.innerHeight;
    // During WebKit scroll restoration the paid row may briefly be offscreen.
    // Keep its horizontal anchor and clamp to the nearest edge until it returns.
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    layer.style.setProperty("--receipt-x", `${Math.max(32, Math.min(width - 32, x))}px`);
    layer.style.setProperty("--receipt-y", `${Math.max(48, Math.min(height - 80, y))}px`);
    frame = view.requestAnimationFrame(position);
  };
  position();
  layer.innerHTML = `<span class="payment-receipt-origin"><span class="payment-receipt-ring"></span><span class="payment-receipt-check">${iconSvg("check")}</span>${Array.from({length:12}, (_, index) => `<i class="payment-receipt-spark" style="--ray-angle:${index * 30}deg;--ray-distance:${48 + index % 3 * 12}px;--ray-delay:${index % 3 * 24}ms"></i>`).join("")}</span>`;
  doc.body.append(layer);
  const cleanup = () => { view.cancelAnimationFrame(frame); layer.remove(); doc.removeEventListener("settle-friends:screen-rendered", cleanup); view.clearTimeout(timer); if (receiptCleanups.get(doc) === cleanup) receiptCleanups.delete(doc); };
  const timer = view.setTimeout(cleanup, 1200);
  receiptCleanups.set(doc, cleanup);
  doc.addEventListener("settle-friends:screen-rendered", cleanup, {once:true});
  return layer;
}

function escapeHtml(value) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

// Presentation only. The caller owns the all-paid guard and payment actions.
export function renderSettlementCompletionView({eventId, isClosed}) {
  return `
    <section class="settlement-celebration-backdrop" aria-label="כל התשלומים סומנו כשולמו">
      <section
        class="settlement-celebration-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settlement-celebration-title"
        aria-describedby="settlement-celebration-description"
        data-event-id="${escapeHtml(eventId)}"
        tabindex="-1"
      >
        <span class="settlement-celebration-mark" aria-hidden="true">${iconSvg("check")}</span>
        <h2 id="settlement-celebration-title">הכול שולם</h2>
        <p id="settlement-celebration-description">כל התשלומים באירוע סומנו כשולמו.</p>
        <div class="settlement-celebration-actions">
          <button
            class="primary-button"
            type="button"
            data-action="archive-settled-event"
            data-event-id="${escapeHtml(eventId)}"
          >${isClosed ? "חזרה לאירועים" : "סגור חשבון"}</button>
          <button
            class="secondary-button"
            type="button"
            data-action="dismiss-settlement-celebration"
          >הישאר בסיכום</button>
        </div>
      </section>
    </section>
  `;
}
