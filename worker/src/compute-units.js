// Precision Colab Compute Units (CU) ledger, sub-second session accounting, and two-point
// empirical burn-rate auto-calibration. Stored as D1 `state` row k='cu_ledger'.
//
// Because Colab isolates VMs from billing APIs, this module tracks exact elapsed GPU runtime
// from notebook lifecycle events (progress -> register -> command check-ins -> unregister),
// guards against silent disconnects (freezing billing at last_seen + 5 s), prevents double-
// counting across hot-switches, tunnel replacements, and mid-run balance syncs, and calibrates
// each GPU tier's real CU/hr burn rate when the owner syncs their balance from Colab.

import { badRequest, json, readJsonObject } from "./http.js";
import { getJson } from "./ollama.js";
import { currentBoot, freshCheckin } from "./server-control.js";
import { readTarget } from "./target.js";
import { nowIso } from "./util.js";

export const CU_LEDGER_KEY = "cu_ledger";

const HEARTBEAT_GRACE_MS = 35_000;
const HALF_POLL_S = 5;
const STALE_FINALIZE_MS = 180_000;
const CHECKIN_THROTTLE_MS = 9_000;
const PENDING_BOOT_WINDOW_MS = 10 * 60_000;
const SAME_RUN_FALLBACK_MS = 5 * 60_000;
const MAX_HISTORY = 12;
const MIN_CALIBRATION_SECONDS = 300;
const MIN_CALIBRATION_BURN_CU = 0.05;
const MIN_DOMINANT_SHARE = 0.85;
const MIN_CALIBRATED_RATE = 0.2;
const MAX_CALIBRATED_RATE = 60;
const MAX_UPTIME_S = 7 * 24 * 3600;
const MAX_REGISTER_UPTIME_S = 24 * 3600;

export const RUN_ID_PATTERN = /^[a-f0-9]{16,64}$/;
export const validRunId = (value) => typeof value === "string" && RUN_ID_PATTERN.test(value);
export const validUptimeSeconds = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_UPTIME_S;

export const GPU_TIERS = Object.freeze([
  { id: "a100_40gb", label: "A100 40GB", defaultRate: 9.59, minRate: 4.5, maxRate: 16.5 },
  { id: "a100_80gb", label: "A100 80GB", defaultRate: 15.0, minRate: 7.0, maxRate: 25.0 },
  { id: "g4", label: "G4 96GB", defaultRate: 13.5, minRate: 5.0, maxRate: 24.0 },
  { id: "l4", label: "L4 24GB", defaultRate: 4.82, minRate: 2.0, maxRate: 9.0 },
  { id: "t4", label: "T4 16GB", defaultRate: 1.96, minRate: 0.5, maxRate: 4.0 },
  { id: "h100", label: "H100 80GB", defaultRate: 22.5, minRate: 10.0, maxRate: 40.0 },
  { id: "v100", label: "V100 16GB", defaultRate: 5.36, minRate: 2.0, maxRate: 10.0 },
  { id: "other", label: "Colab GPU", defaultRate: 4.82, minRate: 0.5, maxRate: 30.0 },
]);

const TIER_BY_ID = new Map(GPU_TIERS.map((tier) => [tier.id, tier]));

function defaultRates() {
  return Object.fromEntries(GPU_TIERS.map((tier) => [tier.id, tier.defaultRate]));
}

function round4(n) {
  return Math.round(n * 10_000) / 10_000;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

export function classifyGpuTier(gpuName = "", gpuVramGib = null) {
  const name = String(gpuName || "");
  const vram = typeof gpuVramGib === "number" && Number.isFinite(gpuVramGib) ? gpuVramGib : null;
  if (/\bh100\b/i.test(name)) return TIER_BY_ID.get("h100");
  if (/\bg4\b|rtx\s*pro\s*6000|blackwell|l40s/i.test(name)) return TIER_BY_ID.get("g4");
  if (/\ba100\b/i.test(name)) {
    if (/80\s*g/i.test(name) || (vram != null && vram >= 60)) return TIER_BY_ID.get("a100_80gb");
    return TIER_BY_ID.get("a100_40gb");
  }
  if (/\bl4\b/i.test(name)) return TIER_BY_ID.get("l4");
  if (/\bv100\b/i.test(name)) return TIER_BY_ID.get("v100");
  if (/\bt4\b/i.test(name)) return TIER_BY_ID.get("t4");
  return TIER_BY_ID.get("other");
}

function defaultLedger() {
  return {
    configured: false,
    balance_cu: 100,
    plan_total_cu: 100,
    rates: defaultRates(),
    rate_sources: {},
    pending_boot: null,
    active: null,
    anchor: null,
    last_synced_at: null,
    history: [],
  };
}

function normalizeLedger(raw) {
  const base = defaultLedger();
  if (!raw || typeof raw !== "object") return base;
  const rates = defaultRates();
  if (raw.rates && typeof raw.rates === "object") {
    for (const tier of GPU_TIERS) {
      const value = raw.rates[tier.id];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0.01 && value <= 200) {
        rates[tier.id] = round4(value);
      }
    }
  }
  const rate_sources = {};
  if (raw.rate_sources && typeof raw.rate_sources === "object") {
    for (const tier of GPU_TIERS) {
      const src = raw.rate_sources[tier.id];
      if (src === "default" || src === "manual" || src === "calibrated") rate_sources[tier.id] = src;
    }
  }
  const balance = typeof raw.balance_cu === "number" && Number.isFinite(raw.balance_cu) && raw.balance_cu >= 0
    ? raw.balance_cu
    : base.balance_cu;
  const planTotal = typeof raw.plan_total_cu === "number" && Number.isFinite(raw.plan_total_cu) && raw.plan_total_cu >= 1
    ? raw.plan_total_cu
    : base.plan_total_cu;
  const anchor = raw.anchor && typeof raw.anchor === "object" && Number.isFinite(raw.anchor.balance_cu) && Number.isFinite(raw.anchor.at_ms)
    ? {
        balance_cu: raw.anchor.balance_cu,
        at_ms: raw.anchor.at_ms,
        tier_seconds: raw.anchor.tier_seconds && typeof raw.anchor.tier_seconds === "object" ? { ...raw.anchor.tier_seconds } : {},
      }
    : null;
  const active = raw.active && typeof raw.active === "object" && typeof raw.active.target === "string" && Number.isFinite(raw.active.started_ms)
    ? {
        id: typeof raw.active.id === "string" ? raw.active.id : `run_${raw.active.started_ms}`,
        run_id: validRunId(raw.active.run_id) ? raw.active.run_id : null,
        target: raw.active.target,
        tier: TIER_BY_ID.has(raw.active.tier) ? raw.active.tier : "other",
        gpu_name: typeof raw.active.gpu_name === "string" ? raw.active.gpu_name : "Colab GPU",
        started_ms: raw.active.started_ms,
        last_seen_ms: Number.isFinite(raw.active.last_seen_ms) ? raw.active.last_seen_ms : raw.active.started_ms,
        max_uptime_s: Number.isFinite(raw.active.max_uptime_s) && raw.active.max_uptime_s >= 0 ? raw.active.max_uptime_s : 0,
        settled_s: Number.isFinite(raw.active.settled_s) && raw.active.settled_s >= 0 ? raw.active.settled_s : 0,
        settled_burned_cu: Number.isFinite(raw.active.settled_burned_cu) && raw.active.settled_burned_cu >= 0 ? raw.active.settled_burned_cu : 0,
        rate_cu_per_hr: Number.isFinite(raw.active.rate_cu_per_hr) && raw.active.rate_cu_per_hr > 0
          ? raw.active.rate_cu_per_hr
          : (rates[raw.active.tier] ?? rates.other),
      }
    : null;
  const pending_boot = raw.pending_boot && typeof raw.pending_boot === "object" && Number.isFinite(raw.pending_boot.started_ms)
    ? {
        started_ms: raw.pending_boot.started_ms,
        last_seen_ms: Number.isFinite(raw.pending_boot.last_seen_ms) ? raw.pending_boot.last_seen_ms : raw.pending_boot.started_ms,
      }
    : null;
  return {
    configured: raw.configured === true,
    balance_cu: balance,
    plan_total_cu: planTotal,
    rates,
    rate_sources,
    pending_boot,
    active,
    anchor,
    last_synced_at: typeof raw.last_synced_at === "string" ? raw.last_synced_at : null,
    history: Array.isArray(raw.history) ? raw.history.slice(0, MAX_HISTORY) : [],
  };
}

async function readLedger(db) {
  const row = await db.prepare("SELECT v FROM state WHERE k = ?1").bind(CU_LEDGER_KEY).first();
  if (!row) return defaultLedger();
  try {
    return normalizeLedger(JSON.parse(row.v));
  } catch {
    return defaultLedger();
  }
}

async function writeLedger(db, ledger) {
  const at = nowIso();
  await db
    .prepare(
      `INSERT INTO state (k, v, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at`,
    )
    .bind(CU_LEDGER_KEY, JSON.stringify(ledger), at)
    .run();
}

export function runTotalSeconds(active, isAlive, nowMs = Date.now()) {
  if (!active) return 0;
  const maxUptime = Number.isFinite(active.max_uptime_s) && active.max_uptime_s >= 0 ? active.max_uptime_s : 0;
  if (isAlive || nowMs - active.last_seen_ms <= HEARTBEAT_GRACE_MS) {
    const wallS = Math.max(0, (nowMs - active.started_ms) / 1000);
    return Math.max(wallS, maxUptime);
  }
  const wallCappedS = Math.max(0, (active.last_seen_ms - active.started_ms) / 1000 + HALF_POLL_S);
  return Math.max(wallCappedS, maxUptime);
}

function addAnchorSeconds(ledger, tier, seconds) {
  if (!ledger.anchor || !(seconds > 0)) return;
  const prev = Number(ledger.anchor.tier_seconds?.[tier] || 0);
  ledger.anchor.tier_seconds = { ...(ledger.anchor.tier_seconds || {}), [tier]: prev + seconds };
}

function settleActivePartial(ledger, isAlive, nowMs) {
  const active = ledger.active;
  if (!active) return 0;
  const totalS = runTotalSeconds(active, isAlive, nowMs);
  const unsettledS = Math.max(0, totalS - (active.settled_s || 0));
  if (unsettledS > 0) {
    const burned = (unsettledS / 3600) * active.rate_cu_per_hr;
    if (ledger.configured) ledger.balance_cu = Math.max(0, ledger.balance_cu - burned);
    addAnchorSeconds(ledger, active.tier, unsettledS);
    active.settled_burned_cu = round4((active.settled_burned_cu || 0) + burned);
    active.settled_s = totalS;
  }
  return totalS;
}

function finalizeActive(ledger, { reason = "stopped", isAlive = false, explicitUptimeS = null, nowMs = Date.now() } = {}) {
  const active = ledger.active;
  if (!active) return null;
  const baseTotal = runTotalSeconds(active, isAlive, nowMs);
  const totalS = validUptimeSeconds(explicitUptimeS) ? Math.max(explicitUptimeS, active.max_uptime_s || 0) : baseTotal;
  const unsettledS = Math.max(0, totalS - (active.settled_s || 0));
  const unsettledBurned = (unsettledS / 3600) * active.rate_cu_per_hr;
  const totalBurned = (active.settled_burned_cu || 0) + unsettledBurned;
  if (ledger.configured && unsettledBurned > 0) {
    ledger.balance_cu = Math.max(0, ledger.balance_cu - unsettledBurned);
  }
  addAnchorSeconds(ledger, active.tier, unsettledS);
  const tierMeta = TIER_BY_ID.get(active.tier) ?? TIER_BY_ID.get("other");
  const entry = {
    id: active.id,
    tier: active.tier,
    label: tierMeta.label,
    gpu_name: active.gpu_name || tierMeta.label,
    started_at: new Date(active.started_ms).toISOString(),
    ended_at: new Date(Math.min(nowMs, active.started_ms + Math.round(totalS * 1000))).toISOString(),
    duration_s: Math.round(totalS),
    rate_cu_per_hr: round4(active.rate_cu_per_hr),
    burned_cu: round4(totalBurned),
    reason,
  };
  ledger.history = [entry, ...(ledger.history || [])].slice(0, MAX_HISTORY);
  ledger.active = null;
  return entry;
}

function makeRunId(nowMs) {
  try {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    return `run_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  } catch {
    return `run_${nowMs.toString(36)}`;
  }
}

export async function recordCuBoot(db, { stage } = {}, nowMs = Date.now()) {
  const ledger = await readLedger(db);
  let dirty = false;
  if (ledger.active && nowMs - ledger.active.last_seen_ms > STALE_FINALIZE_MS) {
    finalizeActive(ledger, { reason: "disconnected", isAlive: false, nowMs });
    dirty = true;
  }
  if (stage === "installing") {
    if (!ledger.active) {
      const keepStart = ledger.pending_boot && nowMs - ledger.pending_boot.last_seen_ms < PENDING_BOOT_WINDOW_MS;
      ledger.pending_boot = {
        started_ms: keepStart ? ledger.pending_boot.started_ms : nowMs,
        last_seen_ms: nowMs,
      };
      dirty = true;
    }
  } else if (stage === "downloading" || stage === "loading" || stage === "connecting") {
    if (!ledger.active) {
      if (ledger.pending_boot && nowMs - ledger.pending_boot.last_seen_ms < PENDING_BOOT_WINDOW_MS) {
        ledger.pending_boot.last_seen_ms = nowMs;
      } else {
        ledger.pending_boot = { started_ms: nowMs, last_seen_ms: nowMs };
      }
      dirty = true;
    }
  } else if (stage === "failed") {
    if (ledger.pending_boot) {
      ledger.pending_boot = null;
      dirty = true;
    }
  }
  if (dirty) await writeLedger(db, ledger);
}

export async function recordCuRegister(db, { target, gpu_name = null, gpu_vram_gib = null, run_id = null, uptime_s = null } = {}, nowMs = Date.now()) {
  if (!target) return;
  const ledger = await readLedger(db);
  const tier = classifyGpuTier(gpu_name, gpu_vram_gib);
  const rate = ledger.rates[tier.id] ?? tier.defaultRate;
  const safeRunId = validRunId(run_id) ? run_id : null;
  const safeUptime = validUptimeSeconds(uptime_s) && uptime_s <= MAX_REGISTER_UPTIME_S ? uptime_s : null;
  const active = ledger.active;

  const sameRun = Boolean(
    active && (
      (safeRunId && active.run_id && safeRunId === active.run_id)
      || (!safeRunId && !active.run_id && (active.target === target || (nowMs - active.last_seen_ms < SAME_RUN_FALLBACK_MS && active.tier === tier.id)))
      || (!safeRunId && active.target === target)
    ),
  );

  if (sameRun) {
    const keepExistingTier = !gpu_name && gpu_vram_gib == null && active.tier !== "other";
    if (!keepExistingTier && (active.tier !== tier.id || active.rate_cu_per_hr !== rate)) {
      settleActivePartial(ledger, true, nowMs);
      active.tier = tier.id;
      active.rate_cu_per_hr = rate;
    }
    active.target = target;
    active.last_seen_ms = nowMs;
    if (safeRunId) active.run_id = safeRunId;
    if (gpu_name) active.gpu_name = gpu_name;
    if (safeUptime != null) {
      active.max_uptime_s = Math.max(active.max_uptime_s || 0, safeUptime);
      active.started_ms = Math.min(active.started_ms, nowMs - safeUptime * 1000);
    }
    ledger.pending_boot = null;
  } else {
    if (active) finalizeActive(ledger, { reason: "replaced", isAlive: false, nowMs });
    const startedMs = safeUptime != null
      ? nowMs - safeUptime * 1000
      : ledger.pending_boot && nowMs - ledger.pending_boot.last_seen_ms < PENDING_BOOT_WINDOW_MS
        ? ledger.pending_boot.started_ms
        : nowMs;
    ledger.active = {
      id: makeRunId(nowMs),
      run_id: safeRunId,
      target,
      tier: tier.id,
      gpu_name: gpu_name || tier.label,
      started_ms: startedMs,
      last_seen_ms: nowMs,
      max_uptime_s: safeUptime ?? 0,
      settled_s: 0,
      settled_burned_cu: 0,
      rate_cu_per_hr: rate,
    };
    ledger.pending_boot = null;
  }
  await writeLedger(db, ledger);
}

export async function recordCuCheckin(db, { target, run_id = null, uptime_s = null } = {}, nowMs = Date.now()) {
  if (!target) return;
  const ledger = await readLedger(db);
  const active = ledger.active;
  if (!active) return;
  const safeRunId = validRunId(run_id) ? run_id : null;
  const matches = (safeRunId && active.run_id && safeRunId === active.run_id) || active.target === target;
  if (!matches) return;
  if (nowMs - active.last_seen_ms < CHECKIN_THROTTLE_MS) return;
  active.last_seen_ms = nowMs;
  if (validUptimeSeconds(uptime_s)) {
    active.max_uptime_s = Math.max(active.max_uptime_s || 0, uptime_s);
    active.started_ms = Math.min(active.started_ms, nowMs - uptime_s * 1000);
  }
  await writeLedger(db, ledger);
}

export async function recordCuUnregister(db, { target, run_id = null, uptime_s = null, reason = "stopped" } = {}, nowMs = Date.now()) {
  if (!target) return;
  const ledger = await readLedger(db);
  const active = ledger.active;
  if (!active) return;
  const safeRunId = validRunId(run_id) ? run_id : null;
  const matches = (safeRunId && active.run_id && safeRunId === active.run_id) || active.target === target;
  if (!matches) return;
  finalizeActive(ledger, {
    reason: typeof reason === "string" && reason ? reason : "stopped",
    isAlive: true,
    explicitUptimeS: validUptimeSeconds(uptime_s) ? uptime_s : null,
    nowMs,
  });
  ledger.pending_boot = null;
  await writeLedger(db, ledger);
}

export function computeCalibrationSuggestion(ledger, newBalanceCu, isAlive = false, nowMs = Date.now()) {
  if (!ledger?.configured || !ledger?.anchor) return { available: false };
  const tierSeconds = {};
  for (const [tier, seconds] of Object.entries(ledger.anchor.tier_seconds || {})) {
    if (Number.isFinite(seconds) && seconds > 0) tierSeconds[tier] = (tierSeconds[tier] || 0) + seconds;
  }
  if (ledger.active) {
    const totalS = runTotalSeconds(ledger.active, isAlive, nowMs);
    const unsettledS = Math.max(0, totalS - (ledger.active.settled_s || 0));
    if (unsettledS > 0) tierSeconds[ledger.active.tier] = (tierSeconds[ledger.active.tier] || 0) + unsettledS;
  }
  const entries = Object.entries(tierSeconds).filter(([, s]) => s > 0);
  const totalSeconds = entries.reduce((sum, [, s]) => sum + s, 0);
  if (totalSeconds < MIN_CALIBRATION_SECONDS) return { available: false };
  const actualBurned = ledger.anchor.balance_cu - newBalanceCu;
  if (!(actualBurned > MIN_CALIBRATION_BURN_CU)) return { available: false };

  entries.sort((a, b) => b[1] - a[1]);
  const [dominantTier, dominantSeconds] = entries[0];
  if (dominantSeconds / totalSeconds < MIN_DOMINANT_SHARE) return { available: false };

  let otherBurned = 0;
  for (const [tier, s] of entries.slice(1)) {
    otherBurned += (s / 3600) * (ledger.rates[tier] ?? TIER_BY_ID.get(tier)?.defaultRate ?? 4.82);
  }
  const measuredRate = (actualBurned - otherBurned) / (dominantSeconds / 3600);
  const meta = TIER_BY_ID.get(dominantTier) ?? TIER_BY_ID.get("other");
  const minRate = meta.minRate ?? MIN_CALIBRATED_RATE;
  const maxRate = meta.maxRate ?? MAX_CALIBRATED_RATE;
  if (!(measuredRate >= minRate && measuredRate <= maxRate)) return { available: false };

  return {
    available: true,
    tier: dominantTier,
    label: meta.label,
    previous_rate: round4(ledger.rates[dominantTier] ?? meta.defaultRate),
    measured_rate: round4(measuredRate),
    elapsed_s: Math.round(dominantSeconds),
    actual_burned_cu: round4(actualBurned),
  };
}

function liveAnchor(ledger, isAlive, nowMs) {
  if (!ledger.anchor) return null;
  const tierSeconds = { ...(ledger.anchor.tier_seconds || {}) };
  if (ledger.active) {
    const totalS = runTotalSeconds(ledger.active, isAlive, nowMs);
    const unsettledS = Math.max(0, totalS - (ledger.active.settled_s || 0));
    if (unsettledS > 0) tierSeconds[ledger.active.tier] = (tierSeconds[ledger.active.tier] || 0) + unsettledS;
  }
  return {
    balance_cu: ledger.anchor.balance_cu,
    at_ms: ledger.anchor.at_ms,
    tier_seconds: tierSeconds,
  };
}

function buildSnapshot(ledger, { isAlive = false, boot = null, nowMs = Date.now() } = {}) {
  const active = ledger.active;
  let unsettledBurned = 0;
  let activeInfo = null;
  if (active) {
    const totalS = runTotalSeconds(active, isAlive, nowMs);
    const unsettledS = Math.max(0, totalS - (active.settled_s || 0));
    unsettledBurned = (unsettledS / 3600) * active.rate_cu_per_hr;
    const totalBurned = (active.settled_burned_cu || 0) + unsettledBurned;
    const tierMeta = TIER_BY_ID.get(active.tier) ?? TIER_BY_ID.get("other");
    activeInfo = {
      tier: active.tier,
      label: tierMeta.label,
      gpu_name: active.gpu_name || tierMeta.label,
      rate_cu_per_hr: round4(active.rate_cu_per_hr),
      rate_source: ledger.rate_sources[active.tier] || "default",
      started_at: new Date(active.started_ms).toISOString(),
      total_elapsed_s: Math.round(totalS * 10) / 10,
      unsettled_elapsed_s: Math.round(unsettledS * 10) / 10,
      session_burned_cu: round4(totalBurned),
      unsettled_burned_cu: round4(unsettledBurned),
      is_alive: isAlive,
    };
  }
  const remainingCu = ledger.configured ? Math.max(0, ledger.balance_cu - unsettledBurned) : null;
  const remainingHoursCurrent = remainingCu != null && activeInfo && activeInfo.rate_cu_per_hr > 0
    ? round2(remainingCu / activeInfo.rate_cu_per_hr)
    : null;
  const hoursFor = (tierId) => {
    if (remainingCu == null) return null;
    const r = ledger.rates[tierId];
    return r > 0 ? round2(remainingCu / r) : null;
  };
  const anchor = liveAnchor(ledger, isAlive, nowMs);
  const anchorTotalS = anchor ? Object.values(anchor.tier_seconds).reduce((sum, s) => sum + (Number(s) || 0), 0) : 0;
  return {
    configured: ledger.configured,
    balance_cu: round4(ledger.balance_cu),
    remaining_cu: remainingCu == null ? null : round4(remainingCu),
    plan_total_cu: round2(ledger.plan_total_cu),
    active: activeInfo,
    booting: Boolean(!active && boot && boot.stage !== "failed"),
    remaining_hours_current: remainingHoursCurrent,
    estimates_hours: {
      a100_80gb: hoursFor("a100_80gb"),
      a100_40gb: hoursFor("a100_40gb"),
      l4: hoursFor("l4"),
      t4: hoursFor("t4"),
    },
    rates: ledger.rates,
    rate_sources: ledger.rate_sources,
    tiers: GPU_TIERS,
    anchor,
    calibration_ready: Boolean(ledger.configured && anchor && anchorTotalS >= MIN_CALIBRATION_SECONDS),
    last_synced_at: ledger.last_synced_at,
    as_of_ms: nowMs,
    history: ledger.history,
  };
}

export async function readComputeUnitsStatus(db, { colabServer = "offline", boot = null } = {}, nowMs = Date.now()) {
  const isAlive = ["ready", "idle", "images", "reconnecting"].includes(colabServer);
  const ledger = await readLedger(db);
  if (ledger.active && !isAlive && nowMs - ledger.active.last_seen_ms > STALE_FINALIZE_MS) {
    finalizeActive(ledger, { reason: "disconnected", isAlive: false, nowMs });
    await writeLedger(db, ledger);
  }
  return buildSnapshot(ledger, { isAlive, boot, nowMs });
}

const CU_PROBE_TIMEOUT_MS = 2_000;

async function isActiveSessionAlive(db, registered, active, nowMs = Date.now()) {
  if (!active || !registered || registered.target !== active.target) return false;
  if (nowMs - active.last_seen_ms <= HEARTBEAT_GRACE_MS) return true;
  if (await freshCheckin(db, registered).catch(() => false)) return true;
  const version = await getJson(registered.target, "/api/version", CU_PROBE_TIMEOUT_MS);
  return Boolean(version);
}

export async function getComputeUnits({ env }) {
  const nowMs = Date.now();
  const [registered, ledger] = await Promise.all([
    readTarget(env.DB).catch(() => null),
    readLedger(env.DB),
  ]);
  const [isAlive, boot] = await Promise.all([
    isActiveSessionAlive(env.DB, registered, ledger.active, nowMs),
    currentBoot(env.DB, registered).catch(() => null),
  ]);
  const cu = await readComputeUnitsStatus(env.DB, { colabServer: isAlive ? "ready" : "offline", boot }, nowMs);
  return json(cu);
}

const ALLOWED_PUT_KEYS = new Set(["balance_cu", "add_cu", "plan_total_cu", "rates", "reset_rates", "auto_calibrate", "clear_history"]);

export async function putComputeUnits({ env, request }) {
  const body = await readJsonObject(request, 8192);
  const unknown = Object.keys(body).filter((k) => !ALLOWED_PUT_KEYS.has(k));
  if (unknown.length) throw badRequest(`Unknown field: ${unknown.join(", ")}.`);

  const nowMs = Date.now();
  const ledger = await readLedger(dbFromEnv(env));
  const registered = await readTarget(env.DB).catch(() => null);
  let isAlive = await isActiveSessionAlive(env.DB, registered, ledger.active, nowMs);
  if (ledger.active && !isAlive && nowMs - ledger.active.last_seen_ms > STALE_FINALIZE_MS) {
    finalizeActive(ledger, { reason: "disconnected", isAlive: false, nowMs });
    isAlive = false;
  }

  if (body.plan_total_cu !== undefined) {
    const v = body.plan_total_cu;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 1 || v > 100_000) {
      throw badRequest('"plan_total_cu" must be a number from 1 to 100000.');
    }
    ledger.plan_total_cu = round2(v);
  }

  if (body.reset_rates === true) {
    ledger.rates = defaultRates();
    ledger.rate_sources = {};
    if (ledger.active) {
      settleActivePartial(ledger, isAlive, nowMs);
      ledger.active.rate_cu_per_hr = ledger.rates[ledger.active.tier] ?? ledger.rates.other;
    }
  } else if (body.reset_rates !== undefined && body.reset_rates !== false) {
    throw badRequest('"reset_rates" must be true or false.');
  }

  if (body.rates !== undefined) {
    if (!body.rates || typeof body.rates !== "object" || Array.isArray(body.rates)) {
      throw badRequest('"rates" must be an object mapping GPU tier IDs to CU/hr.');
    }
    let settledForRateChange = false;
    for (const [tierId, rate] of Object.entries(body.rates)) {
      if (!TIER_BY_ID.has(tierId)) throw badRequest(`Unknown GPU tier: ${tierId}.`);
      if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0.01 || rate > 200) {
        throw badRequest(`Rate for "${tierId}" must be a number from 0.01 to 200.`);
      }
      if (ledger.active && ledger.active.tier === tierId && !settledForRateChange) {
        settleActivePartial(ledger, isAlive, nowMs);
        settledForRateChange = true;
      }
      ledger.rates[tierId] = round4(rate);
      ledger.rate_sources[tierId] = "manual";
      if (ledger.active && ledger.active.tier === tierId) {
        ledger.active.rate_cu_per_hr = ledger.rates[tierId];
      }
    }
  }

  let calibration = null;
  if (body.balance_cu !== undefined) {
    const newBal = body.balance_cu;
    if (typeof newBal !== "number" || !Number.isFinite(newBal) || newBal < 0 || newBal > 100_000) {
      throw badRequest('"balance_cu" must be a number from 0 to 100000.');
    }
    const manualRateSet = Boolean(body.reset_rates === true || (body.rates && typeof body.rates === "object" && Object.keys(body.rates).length > 0));
    if (body.auto_calibrate === true && !manualRateSet) {
      const suggestion = computeCalibrationSuggestion(ledger, newBal, isAlive, nowMs);
      if (suggestion.available) {
        ledger.rates[suggestion.tier] = suggestion.measured_rate;
        ledger.rate_sources[suggestion.tier] = "calibrated";
        calibration = suggestion;
      }
    }
    ledger.configured = true;
    ledger.balance_cu = round4(newBal);
    ledger.last_synced_at = new Date(nowMs).toISOString();
    if (ledger.active) {
      const nextRate = ledger.rates[ledger.active.tier] ?? ledger.rates.other;
      const totalS = runTotalSeconds(ledger.active, isAlive, nowMs);
      const priorUnsettledS = Math.max(0, totalS - (ledger.active.settled_s || 0));
      ledger.active.settled_burned_cu = round4((ledger.active.settled_burned_cu || 0) + (priorUnsettledS / 3600) * nextRate);
      ledger.active.settled_s = totalS;
      ledger.active.rate_cu_per_hr = nextRate;
    }
    ledger.anchor = { balance_cu: round4(newBal), at_ms: nowMs, tier_seconds: {} };
  }

  if (body.add_cu !== undefined) {
    const delta = body.add_cu;
    if (typeof delta !== "number" || !Number.isFinite(delta) || delta < 0.01 || delta > 100_000) {
      throw badRequest('"add_cu" must be a number from 0.01 to 100000.');
    }
    if (ledger.active && !ledger.configured) {
      const totalS = runTotalSeconds(ledger.active, isAlive, nowMs);
      const priorUnsettledS = Math.max(0, totalS - (ledger.active.settled_s || 0));
      ledger.active.settled_burned_cu = round4((ledger.active.settled_burned_cu || 0) + (priorUnsettledS / 3600) * ledger.active.rate_cu_per_hr);
      ledger.active.settled_s = totalS;
      ledger.balance_cu = round4(delta);
    } else {
      ledger.balance_cu = round4(Math.min(100_000, ledger.balance_cu + delta));
    }
    ledger.configured = true;
    if (ledger.anchor) {
      ledger.anchor.balance_cu = round4(Math.min(100_000, ledger.anchor.balance_cu + delta));
    } else {
      ledger.anchor = { balance_cu: ledger.balance_cu, at_ms: nowMs, tier_seconds: {} };
    }
    ledger.last_synced_at = new Date(nowMs).toISOString();
  }

  if (body.clear_history === true) {
    ledger.history = [];
  } else if (body.clear_history !== undefined && body.clear_history !== false) {
    throw badRequest('"clear_history" must be true or false.');
  }

  await writeLedger(env.DB, ledger);
  const snapshot = buildSnapshot(ledger, { isAlive, nowMs });
  return json(calibration ? { ...snapshot, calibrated: calibration } : snapshot);
}

function dbFromEnv(env) {
  return env.DB;
}
