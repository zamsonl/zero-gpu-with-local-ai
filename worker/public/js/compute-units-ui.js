// Precision Colab Compute Units (CU) estimator UI: live sub-second interpolation between polls,
// two-point empirical burn-rate calibration preview, and the sync/settings dialog.

import { api } from "./api.js";
import { h, icon } from "./dom.js";
import { animateDialogDismissal, dismiss } from "./motion.js";
import { timeAgo } from "./time.js";
import { toast } from "./toast.js";

const LIVE_SERVERS = new Set(["ready", "idle", "images", "reconnecting"]);
const MAX_INTERPOLATION_S = 45;
const MIN_CALIBRATION_SECONDS = 300;
const MIN_CALIBRATION_BURN_CU = 0.05;
const MIN_DOMINANT_SHARE = 0.85;
const MIN_CALIBRATED_RATE = 0.2;
const MAX_CALIBRATED_RATE = 60;

export function colabServerState(statusObj) {
  return statusObj?.colab_server || statusObj?.server || null;
}

export function formatCu(value, decimals = 2) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return value.toFixed(decimals);
}

export function formatDuration(seconds, { showSeconds = false } = {}) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "—";
  const total = Math.max(0, Math.round(seconds));
  const hPart = Math.floor(total / 3600);
  const mPart = Math.floor((total % 3600) / 60);
  const sPart = total % 60;
  if (hPart > 0) {
    if (showSeconds) return `${hPart}h ${String(mPart).padStart(2, "0")}m ${String(sPart).padStart(2, "0")}s`;
    return mPart > 0 ? `${hPart}h ${mPart}m` : `${hPart}h`;
  }
  if (mPart > 0) {
    return showSeconds ? `${mPart}m ${String(sPart).padStart(2, "0")}s` : `${mPart}m`;
  }
  return `${sPart}s`;
}

export function formatHoursLeft(hours) {
  if (typeof hours !== "number" || !Number.isFinite(hours) || hours < 0) return "—";
  if (hours >= 100) return `${Math.round(hours)}h`;
  if (hours >= 10) return `${hours.toFixed(1)}h`;
  return formatDuration(hours * 3600);
}

/**
 * Pure sub-second interpolator between `/v1/status` polls. Bounded to 45 s so a disconnected tab
 * never free-wheels if the network drops.
 */
export function liveComputeUnits(cu, serverState, receivedAtMs = Date.now(), nowMs = Date.now()) {
  if (!cu || typeof cu !== "object") return null;
  const active = cu.active;
  const canTick = Boolean(active?.is_alive && active.rate_cu_per_hr > 0 && (!serverState || LIVE_SERVERS.has(serverState)));
  const extraS = canTick ? Math.max(0, Math.min(MAX_INTERPOLATION_S, (nowMs - receivedAtMs) / 1000)) : 0;
  const extraCu = canTick ? (extraS / 3600) * active.rate_cu_per_hr : 0;
  const remainingCu = cu.configured && typeof cu.remaining_cu === "number"
    ? Math.max(0, cu.remaining_cu - extraCu)
    : null;
  const sessionBurnedCu = active ? Math.max(0, (active.session_burned_cu || 0) + extraCu) : 0;
  const sessionElapsedS = active ? Math.max(0, (active.total_elapsed_s || 0) + extraS) : 0;
  const hoursLeft = remainingCu != null && active?.rate_cu_per_hr > 0
    ? remainingCu / active.rate_cu_per_hr
    : null;
  const hoursFor = (tierId) => {
    const rate = cu.rates?.[tierId];
    return remainingCu != null && rate > 0 ? remainingCu / rate : null;
  };
  const planTotal = Math.max(1, cu.plan_total_cu || 100);
  const fraction = remainingCu == null ? 0 : Math.max(0, Math.min(1, remainingCu / planTotal));
  return {
    configured: Boolean(cu.configured),
    remainingCu,
    planTotal,
    fraction,
    tone: fraction <= 0.1 ? "err" : fraction <= 0.25 ? "warn" : "ok",
    sessionBurnedCu,
    sessionElapsedS,
    hoursLeft,
    estimates: {
      a100_80gb: hoursFor("a100_80gb"),
      a100_40gb: hoursFor("a100_40gb"),
      l4: hoursFor("l4"),
      t4: hoursFor("t4"),
    },
    extraS,
    isLive: canTick,
  };
}

function formatRateInput(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return "0.00";
  const fixed4 = num.toFixed(4);
  if (fixed4.endsWith("00")) return num.toFixed(2);
  return fixed4.replace(/0+$/, "");
}

/**
 * Parses pasted text from Google Colab's "View resources" panel, e.g.:
 *   Available: 82.66 compute units
 *   Usage rate: approximately 9.59 per hour
 *   GPU RAM  27.1 / 40.0 GB
 */
export function parseColabResourcesText(text) {
  const raw = String(text ?? "");
  if (!raw.trim()) return { balanceCu: null, rateCuPerHr: null, gpuVramGb: null };
  const balMatch = /available\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*compute\s*units?/i.exec(raw);
  const rateMatch = /(?:usage\s*rate\s*:\s*(?:approximately|approx\.?|~)?\s*|currently\s+using\s+(?:approximately\s+)?)([0-9]+(?:\.[0-9]+)?)\s*(?:compute\s*units?\s*)?(?:per\s*hour|\/\s*h(?:r|our)?)/i.exec(raw);
  const vramMatch = /gpu\s*ram[\s\S]{0,40}?\/\s*([0-9]+(?:\.[0-9]+)?)\s*gb/i.exec(raw);
  const num = (m, min, max) => {
    if (!m) return null;
    const v = Number(m[1]);
    return Number.isFinite(v) && v >= min && v <= max ? v : null;
  };
  return {
    balanceCu: num(balMatch, 0, 100_000),
    rateCuPerHr: num(rateMatch, 0.01, 200),
    gpuVramGb: num(vramMatch, 1, 2048),
  };
}

function previewCalibration(cu, newBalanceCu) {
  if (!cu?.configured || !cu?.anchor || !Number.isFinite(newBalanceCu)) return null;
  const entries = Object.entries(cu.anchor.tier_seconds || {}).filter(([, s]) => Number.isFinite(s) && s > 0);
  const totalSeconds = entries.reduce((sum, [, s]) => sum + s, 0);
  if (totalSeconds < MIN_CALIBRATION_SECONDS) return null;
  const actualBurned = cu.anchor.balance_cu - newBalanceCu;
  if (!(actualBurned > MIN_CALIBRATION_BURN_CU)) return null;
  entries.sort((a, b) => b[1] - a[1]);
  const [dominantTier, dominantSeconds] = entries[0];
  if (dominantSeconds / totalSeconds < MIN_DOMINANT_SHARE) return null;
  let otherBurned = 0;
  for (const [tier, s] of entries.slice(1)) {
    otherBurned += (s / 3600) * (cu.rates?.[tier] ?? 4.82);
  }
  const measuredRate = (actualBurned - otherBurned) / (dominantSeconds / 3600);
  const meta = (cu.tiers || []).find((t) => t.id === dominantTier);
  const minRate = meta?.minRate ?? MIN_CALIBRATED_RATE;
  const maxRate = meta?.maxRate ?? MAX_CALIBRATED_RATE;
  if (!(measuredRate >= minRate && measuredRate <= maxRate)) return null;
  const wallS = Math.max(0, (Date.now() - cu.anchor.at_ms) / 1000);
  const untrackedGap = wallS > totalSeconds * 1.5 + 300;
  return {
    tier: dominantTier,
    label: meta?.label || dominantTier,
    previousRate: cu.rates?.[dominantTier] ?? meta?.defaultRate ?? 0,
    measuredRate,
    elapsedS: dominantSeconds,
    actualBurned,
    untrackedGap,
  };
}

const SOURCE_LABELS = {
  calibrated: "Calibrated",
  manual: "Manual",
  default: "Default",
};

const STOP_LABELS = {
  idle: "Idle timeout",
  requested: "Stopped",
  browser_closed: "Browser closed",
  replaced: "Replaced",
  runtime_limit: "12h limit",
  tunnel_failed: "Tunnel lost",
  crashed: "Crashed",
  terminated: "Terminated",
  disconnected: "Disconnected",
};

let activeDialog = null;

export async function openComputeUnitsDialog({ status } = {}) {
  if (activeDialog?.open) {
    activeDialog.focus();
    return;
  }
  const close = h("button", { class: "icon-button", type: "button", "aria-label": "Close", title: "Close (Esc)" }, icon("close"));
  const body = h("div", { class: "cu-dialog-body" }, h("p", { class: "settings-note", text: "Loading compute units ledger…" }));
  const errorEl = h("p", { class: "settings-error", role: "alert", hidden: true });
  const cancel = h("button", { class: "button", type: "button", text: "Cancel" });
  const save = h("button", { class: "button button-primary", type: "submit", text: "Save", disabled: true });
  const form = h(
    "form",
    { class: "settings-form", method: "dialog", novalidate: true },
    h(
      "header",
      { class: "settings-head" },
      h("div", { class: "cu-head-copy" }, h("h2", { class: "dialog-title", id: "cu-dialog-title", text: "Colab compute units" })),
      close,
    ),
    body,
    errorEl,
    h("footer", { class: "settings-foot" }, h("span", { class: "settings-spacer" }), cancel, save),
  );
  const dialog = h("dialog", { class: "dialog settings-dialog cu-dialog", "aria-labelledby": "cu-dialog-title" }, form);
  activeDialog = dialog;

  let cu = status?.status?.compute_units || null;
  let cuReceivedAt = Date.now();
  let balanceInput = null;
  let capInput = null;
  let autoCalInput = null;
  let rateInputs = new Map();
  let rateSourceBadges = new Map();
  let dirtyBalance = false;
  let dirtyCap = false;
  let dirtyRates = new Set();
  let liveTickTimer = null;
  let onStatusChange = null;

  const stop = () => {
    clearInterval(liveTickTimer);
    liveTickTimer = null;
    if (onStatusChange) status?.removeEventListener?.("change", onStatusChange);
    onStatusChange = null;
    if (activeDialog === dialog) activeDialog = null;
  };
  close.addEventListener("click", () => dismiss(dialog));
  cancel.addEventListener("click", () => dismiss(dialog));
  animateDialogDismissal(dialog);
  dialog.addEventListener("close", () => {
    stop();
    dialog.remove();
  });
  document.body.append(dialog);
  dialog.showModal();

  try {
    cu = await api.computeUnits();
    cuReceivedAt = Date.now();
  } catch (err) {
    if (!cu) {
      body.replaceChildren(h("p", { class: "settings-note is-error", text: `Couldn't load compute units: ${err.message}` }));
      return;
    }
  }
  if (!dialog.isConnected) return;

  const tiers = cu.tiers || [];
  const primaryTierId = cu.active?.tier || "a100_40gb";
  const primaryTier = tiers.find((t) => t.id === primaryTierId) || tiers[0] || null;

  const remainingVal = h("strong", { class: "cu-summary-value" });
  const remainingSub = h("span", { class: "cu-summary-sub" });
  const burnVal = h("strong", { class: "cu-summary-value" });
  const burnSub = h("span", { class: "cu-summary-sub" });
  const etaRow = h("div", { class: "cu-eta-row" });

  const calBox = h("div", { class: "cu-calibration-box", hidden: true });
  const calText = h("p", { class: "cu-calibration-text" });
  autoCalInput = h("input", { type: "checkbox", id: "cu-auto-cal" });
  calBox.append(
    calText,
    h("label", { class: "settings-check cu-cal-check", for: "cu-auto-cal" }, autoCalInput, "Replace GPU burn rate with empirical estimate (only if no other Colab notebooks ran)"),
  );

  const pasteInput = h("input", {
    class: "settings-input",
    id: "cu-paste",
    type: "text",
    autocomplete: "off",
    placeholder: "Paste Colab 'View resources' text to auto-fill balance & rate…",
  });
  const pasteNote = h("p", { class: "settings-hint", hidden: true });

  const initialBal = cu.configured && cu.remaining_cu != null ? cu.remaining_cu.toFixed(2) : "";
  balanceInput = h("input", {
    class: "settings-input cu-number-input",
    id: "cu-balance",
    type: "number",
    step: "0.01",
    min: "0",
    max: "100000",
    inputmode: "decimal",
    placeholder: "e.g. 87.45",
    value: initialBal,
  });
  capInput = h("input", {
    class: "settings-input cu-number-input",
    id: "cu-plan-total",
    type: "number",
    step: "1",
    min: "1",
    max: "100000",
    inputmode: "decimal",
    value: String(cu.plan_total_cu || 100),
  });

  const add100 = h("button", {
    class: "button cu-inline-btn",
    type: "button",
    text: "+100 CU renewal",
    onclick: async () => {
      add100.disabled = true;
      errorEl.hidden = true;
      try {
        cu = await api.saveComputeUnits({ add_cu: 100 });
        cuReceivedAt = Date.now();
        dirtyBalance = false;
        balanceInput.value = cu.remaining_cu != null ? cu.remaining_cu.toFixed(2) : "100.00";
        renderSummary();
        renderHistory();
        await status?.refresh();
        toast("Added 100.00 CU to balance.", { tone: "ok" });
      } catch (err) {
        errorEl.textContent = err.message || "Couldn't add compute units.";
        errorEl.hidden = false;
      } finally {
        add100.disabled = false;
      }
    },
  });

  const updateCalibrationPreview = () => {
    const raw = balanceInput.value.trim();
    const num = raw === "" ? NaN : Number(raw);
    const preview = dirtyBalance && !dirtyRates.size ? previewCalibration(cu, num) : null;
    if (!preview) {
      calBox.hidden = true;
      return;
    }
    const gapNote = preview.untrackedGap ? " Warning: untracked time elapsed since the last sync." : "";
    calText.textContent = `Measured ${preview.label} burn rate over ${formatDuration(preview.elapsedS)}: ${preview.measuredRate.toFixed(4)} CU/hr (was ${preview.previousRate.toFixed(4)} CU/hr; ${preview.actualBurned.toFixed(2)} CU used).${gapNote}`;
    calBox.hidden = false;
  };

  const applyPastedResources = (rawText) => {
    const parsed = parseColabResourcesText(rawText);
    const filled = [];
    if (parsed.balanceCu != null) {
      balanceInput.value = parsed.balanceCu.toFixed(2);
      dirtyBalance = true;
      filled.push(`${parsed.balanceCu.toFixed(2)} CU`);
    }
    if (parsed.rateCuPerHr != null) {
      let targetTier = primaryTierId;
      if (!cu.active && parsed.gpuVramGb != null) {
        if (parsed.gpuVramGb >= 60) targetTier = "a100_80gb";
        else if (parsed.gpuVramGb >= 35) targetTier = "a100_40gb";
        else if (parsed.gpuVramGb >= 20) targetTier = "l4";
        else if (parsed.gpuVramGb <= 17) targetTier = "t4";
      }
      const rateVal = formatRateInput(parsed.rateCuPerHr);
      for (const input of rateInputs.get(targetTier) || []) input.value = rateVal;
      dirtyRates.add(targetTier);
      if (autoCalInput) autoCalInput.checked = false;
      const tierLabel = tiers.find((t) => t.id === targetTier)?.label || targetTier;
      filled.push(`${parsed.rateCuPerHr.toFixed(2)} CU/hr for ${tierLabel}`);
    }
    if (!filled.length) {
      if (rawText.trim()) {
        pasteNote.textContent = "Couldn't find Available compute units or Usage rate in that text.";
        pasteNote.hidden = false;
      }
      return;
    }
    pasteInput.value = "";
    pasteNote.textContent = `Filled ${filled.join(" and ")}. Click Save to apply.`;
    pasteNote.hidden = false;
    updateCalibrationPreview();
  };
  pasteInput.addEventListener("paste", (event) => {
    const pasted = event.clipboardData?.getData?.("text/plain") || "";
    if (!pasted) return;
    event.preventDefault();
    applyPastedResources(pasted);
  });
  pasteInput.addEventListener("input", () => {
    const val = pasteInput.value;
    if (/available\s*:|usage\s*rate\s*:|currently\s+using/i.test(val)) applyPastedResources(val);
    else if (!val.trim()) pasteNote.hidden = true;
  });

  balanceInput.addEventListener("input", () => {
    dirtyBalance = true;
    updateCalibrationPreview();
  });
  capInput.addEventListener("input", () => {
    dirtyCap = true;
  });

  rateInputs = new Map();
  rateSourceBadges = new Map();
  const makeRateRow = (tier, { primary = false } = {}) => {
    const src = cu.rate_sources?.[tier.id] || "default";
    const badge = h("span", { class: `cu-source-badge is-${src}`, text: SOURCE_LABELS[src] || "Default" });
    const badgeList = rateSourceBadges.get(tier.id) || [];
    badgeList.push(badge);
    rateSourceBadges.set(tier.id, badgeList);
    const input = h("input", {
      class: "settings-input cu-rate-input",
      id: `cu-rate-${tier.id}${primary ? "-primary" : ""}`,
      type: "number",
      step: "0.0001",
      min: "0.01",
      max: "200",
      inputmode: "decimal",
      value: formatRateInput(cu.rates?.[tier.id] ?? tier.defaultRate),
    });
    input.addEventListener("input", () => {
      dirtyRates.add(tier.id);
      if (autoCalInput && tier.id === primaryTierId) autoCalInput.checked = false;
      for (const other of rateInputs.get(tier.id) || []) {
        if (other !== input) other.value = input.value;
      }
      updateCalibrationPreview();
    });
    const list = rateInputs.get(tier.id) || [];
    list.push(input);
    rateInputs.set(tier.id, list);
    return h(
      "div",
      { class: `cu-rate-row${primary ? " is-primary" : ""}` },
      h(
        "label",
        { class: "cu-rate-label", for: input.id },
        h("span", { text: tier.label }),
        badge,
      ),
      h("div", { class: "cu-rate-field" }, input, h("span", { class: "cu-rate-unit", text: "CU/hr" })),
    );
  };

  const syncRateBadges = () => {
    for (const tier of tiers) {
      const src = cu.rate_sources?.[tier.id] || "default";
      for (const badge of rateSourceBadges.get(tier.id) || []) {
        badge.className = `cu-source-badge is-${src}`;
        badge.textContent = SOURCE_LABELS[src] || "Default";
      }
    }
  };

  const resetRates = h("button", {
    class: "button cu-inline-btn",
    type: "button",
    text: "Reset default rates",
    onclick: async () => {
      resetRates.disabled = true;
      errorEl.hidden = true;
      try {
        cu = await api.saveComputeUnits({ reset_rates: true });
        cuReceivedAt = Date.now();
        dirtyRates.clear();
        for (const tier of tiers) {
          const val = formatRateInput(cu.rates?.[tier.id] ?? tier.defaultRate);
          for (const input of rateInputs.get(tier.id) || []) input.value = val;
        }
        syncRateBadges();
        renderSummary();
        updateCalibrationPreview();
        await status?.refresh();
        toast("Reset GPU burn rates to defaults.", { tone: "ok" });
      } catch (err) {
        errorEl.textContent = err.message || "Couldn't reset rates.";
        errorEl.hidden = false;
      } finally {
        resetRates.disabled = false;
      }
    },
  });

  const historyWrap = h("div", { class: "cu-history" });
  const clearHistoryBtn = h("button", {
    class: "text-button cu-clear-btn",
    type: "button",
    text: "Clear",
    hidden: !(cu.history?.length),
    onclick: async () => {
      clearHistoryBtn.disabled = true;
      errorEl.hidden = true;
      try {
        cu = await api.saveComputeUnits({ clear_history: true });
        cuReceivedAt = Date.now();
        renderHistory();
        await status?.refresh();
        toast("Cleared session history.", { tone: "ok" });
      } catch (err) {
        errorEl.textContent = err.message || "Couldn't clear session history.";
        errorEl.hidden = false;
      } finally {
        clearHistoryBtn.disabled = false;
      }
    },
  });

  const renderHistory = () => {
    clearHistoryBtn.hidden = !(cu.history?.length);
    const items = [];
    if (cu.active) {
      const live = liveComputeUnits(cu, colabServerState(status?.status), cuReceivedAt);
      items.push(
        h(
          "div",
          { class: "cu-history-row is-active" },
          h("span", { class: "cu-history-gpu", text: `${cu.active.label} · ${cu.active.is_alive ? "Live" : "Stale"}` }),
          h("span", { class: "cu-history-meta", text: `${formatDuration(live?.sessionElapsedS ?? cu.active.total_elapsed_s, { showSeconds: true })} · ${cu.active.rate_cu_per_hr.toFixed(2)}/h` }),
          h("span", { class: "cu-history-burn", text: `-${formatCu(live?.sessionBurnedCu ?? cu.active.session_burned_cu)} CU` }),
        ),
      );
    }
    for (const run of cu.history || []) {
      items.push(
        h(
          "div",
          { class: "cu-history-row" },
          h("span", { class: "cu-history-gpu", text: `${run.label || run.tier} · ${STOP_LABELS[run.reason] || run.reason || "Stopped"}` }),
          h("span", { class: "cu-history-meta", text: `${formatDuration(run.duration_s, { showSeconds: true })} · ${Number(run.rate_cu_per_hr || 0).toFixed(2)}/h` }),
          h("span", { class: "cu-history-burn", text: `-${formatCu(run.burned_cu)} CU` }),
        ),
      );
    }
    if (!items.length) {
      historyWrap.replaceChildren(h("p", { class: "settings-hint", text: "No Colab sessions recorded yet." }));
    } else {
      historyWrap.replaceChildren(...items);
    }
  };

  const renderSummary = () => {
    const live = liveComputeUnits(cu, colabServerState(status?.status), cuReceivedAt);
    if (live?.configured && live.remainingCu != null) {
      remainingVal.textContent = `${formatCu(live.remainingCu)} CU`;
      const synced = cu.last_synced_at ? ` · synced ${timeAgo(cu.last_synced_at)}` : "";
      remainingSub.textContent = `of ${formatCu(live.planTotal, 0)} CU${synced}`;
    } else {
      remainingVal.textContent = "Not set";
      remainingSub.textContent = "Sync once from Colab";
    }
    if (cu.active && live?.isLive) {
      burnVal.textContent = `-${cu.active.rate_cu_per_hr.toFixed(2)} CU/h`;
      burnSub.textContent = live.hoursLeft != null ? `${cu.active.label} · ~${formatHoursLeft(live.hoursLeft)} left` : cu.active.label;
    } else if (cu.booting) {
      burnVal.textContent = "Starting";
      burnSub.textContent = "Tracking startup time";
    } else {
      burnVal.textContent = "0.00 CU/h";
      burnSub.textContent = "Colab offline";
    }
    if (live?.configured && live.remainingCu != null) {
      etaRow.replaceChildren(
        h("span", { class: "cu-eta-chip", text: `A100 80GB ~${formatHoursLeft(live.estimates.a100_80gb)}` }),
        h("span", { class: "cu-eta-chip", text: `A100 40GB ~${formatHoursLeft(live.estimates.a100_40gb)}` }),
        h("span", { class: "cu-eta-chip", text: `L4 ~${formatHoursLeft(live.estimates.l4)}` }),
        h("span", { class: "cu-eta-chip", text: `T4 ~${formatHoursLeft(live.estimates.t4)}` }),
      );
      etaRow.hidden = false;
    } else {
      etaRow.hidden = true;
    }
  };

  const otherTiers = primaryTier ? tiers.filter((t) => t.id !== primaryTier.id) : [];
  body.replaceChildren(
    h(
      "div",
      { class: "cu-summary" },
      h("div", { class: "cu-summary-item" }, h("span", { class: "cu-summary-label", text: "Estimated balance" }), remainingVal, remainingSub),
      h("div", { class: "cu-summary-item" }, h("span", { class: "cu-summary-label", text: "Current burn rate" }), burnVal, burnSub),
      etaRow,
    ),
    h(
      "section",
      { class: "settings-section cu-section" },
      h("h3", { class: "settings-section-title", text: "Sync balance" }),
      h("p", { class: "settings-hint", text: "In Colab, click the top-right RAM/Disk bar → View resources, then paste that text below or enter Available compute units." }),
      h("div", { class: "settings-field" }, h("label", { class: "settings-label", for: "cu-paste", text: "Quick paste from Colab" }), pasteInput, pasteNote),
      h(
        "div",
        { class: "cu-input-grid" },
        h("div", { class: "settings-field" }, h("label", { class: "settings-label", for: "cu-balance", text: "Available compute units" }), balanceInput),
        h("div", { class: "settings-field" }, h("label", { class: "settings-label", for: "cu-plan-total", text: "Plan / meter cap (CU)" }), capInput),
      ),
      h("div", { class: "cu-inline-actions" }, add100),
      calBox,
    ),
    h(
      "section",
      { class: "settings-section cu-section" },
      h("h3", { class: "settings-section-title", text: "GPU burn rates (CU / hour)" }),
      h("p", { class: "settings-hint", text: "Enter Colab's exact \"Usage rate: approximately X.XX per hour\" from View resources, or paste the resource panel above." }),
      primaryTier ? makeRateRow(primaryTier, { primary: true }) : null,
      h(
        "details",
        { class: "cu-rates-details" },
        h("summary", { text: "All GPU tiers" }),
        h("div", { class: "cu-rates-list" }, ...otherTiers.map((tier) => makeRateRow(tier))),
      ),
      h("div", { class: "cu-inline-actions" }, resetRates),
    ),
    h(
      "section",
      { class: "settings-section cu-section" },
      h("div", { class: "cu-section-head" }, h("h3", { class: "settings-section-title", text: "Recent sessions" }), clearHistoryBtn),
      historyWrap,
    ),
  );

  const syncLiveTimer = () => {
    const shouldTick = Boolean(cu?.active?.is_alive);
    if (shouldTick && !liveTickTimer) {
      liveTickTimer = setInterval(() => {
        renderSummary();
        renderHistory();
      }, 1000);
    } else if (!shouldTick && liveTickTimer) {
      clearInterval(liveTickTimer);
      liveTickTimer = null;
    }
  };

  onStatusChange = () => {
    const next = status?.status?.compute_units;
    if (!next || !dialog.isConnected) return;
    cu = next;
    cuReceivedAt = Date.now();
    syncLiveTimer();
    syncRateBadges();
    renderSummary();
    renderHistory();
    updateCalibrationPreview();
  };
  status?.addEventListener?.("change", onStatusChange);

  renderSummary();
  renderHistory();
  save.disabled = false;
  balanceInput.focus();
  syncLiveTimer();

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorEl.hidden = true;
    const payload = {};
    if (dirtyBalance || !cu.configured) {
      const raw = balanceInput.value.trim();
      if (raw === "") {
        if (!cu.configured) {
          errorEl.textContent = "Enter your current Available compute units from Colab.";
          errorEl.hidden = false;
          balanceInput.focus();
          return;
        }
      } else {
        const val = Number(raw);
        if (!Number.isFinite(val) || val < 0 || val > 100_000) {
          errorEl.textContent = "Balance must be a number between 0 and 100,000.";
          errorEl.hidden = false;
          balanceInput.focus();
          return;
        }
        payload.balance_cu = val;
        if (!dirtyRates.size && autoCalInput?.checked) payload.auto_calibrate = true;
      }
    }
    if (dirtyCap) {
      const cap = Number(capInput.value);
      if (!Number.isFinite(cap) || cap < 1 || cap > 100_000) {
        errorEl.textContent = "Plan cap must be a number between 1 and 100,000.";
        errorEl.hidden = false;
        capInput.focus();
        return;
      }
      payload.plan_total_cu = cap;
    }
    if (dirtyRates.size) {
      const rates = {};
      for (const tierId of dirtyRates) {
        const input = rateInputs.get(tierId)?.[0];
        const val = Number(input?.value);
        if (!Number.isFinite(val) || val < 0.01 || val > 200) {
          errorEl.textContent = "Burn rates must be between 0.01 and 200 CU/hr.";
          errorEl.hidden = false;
          input?.focus();
          return;
        }
        rates[tierId] = val;
      }
      payload.rates = rates;
    }
    if (!Object.keys(payload).length) {
      dismiss(dialog);
      return;
    }

    save.disabled = true;
    save.textContent = "Saving…";
    try {
      const saved = await api.saveComputeUnits(payload);
      await status?.refresh();
      if (saved.calibrated?.available) {
        toast(`Synced ${formatCu(saved.remaining_cu)} CU & calibrated ${saved.calibrated.label} to ${saved.calibrated.measured_rate.toFixed(4)} CU/hr.`, { tone: "ok" });
      } else if (saved.configured) {
        toast(`Saved compute units (${formatCu(saved.remaining_cu)} CU).`, { tone: "ok" });
      } else {
        toast("Saved GPU burn rates.", { tone: "ok" });
      }
      dismiss(dialog);
    } catch (err) {
      errorEl.textContent = `Couldn't save compute units: ${err.message}`;
      errorEl.hidden = false;
      save.disabled = false;
      save.textContent = "Save";
    }
  });
}
