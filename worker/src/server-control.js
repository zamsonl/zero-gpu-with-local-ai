// What the page knows about the Colab model server beyond "is it up": start-up progress
// (D1 `state` row k='boot'), shutdown requests (k='shutdown'), latest check-in (k='server_idle'),
// why the last server stopped (k='server_stop'), and remembered GPU fit per profile (k='colab_fit').

import { HttpError, badRequest, json, readJsonObject } from "./http.js";
import { imageCommand, readMode } from "./images.js";
import { readPreferences, DEFAULT_IDLE_MINUTES } from "./preferences.js";
import { readModelSelection, readModelSwitch } from "./models.js";
import { readTarget } from "./target.js";
import { nowIso } from "./util.js";

export const BOOT_STAGES = ["installing", "downloading", "loading", "connecting", "failed"];
// A notebook reports at least every 30 s while it starts; older news means it stopped reporting.
// A failed start-up is the exception: it stays on the page until the next start.
const BOOT_FRESH_MS = 10 * 60_000;
const FAILED_BOOT_FRESH_MS = 12 * 3600_000;
// A running notebook polls /_relay/command every ~10 s. A check-in this recent means it is alive even
// when its tunnel doesn't answer; one replacing its tunnel counts for longer.
export const CHECKIN_FRESH_MS = 90_000;
const RECONNECT_FRESH_MS = 5 * 60_000;
// Why a server stopped, as its notebook says when it signs off (POST /_relay/unregister).
export const STOP_REASONS = ["idle", "requested", "browser_closed", "replaced", "runtime_limit", "tunnel_failed", "crashed", "terminated"];
// Grace periods for "Disconnect Colab when browser closes":
// 15 s after an explicit tab close (so F5 / reloads stay connected), or 75 s without any heartbeat.
const PRESENCE_CLOSE_GRACE_MS = 15_000;
const PRESENCE_STALE_MS = 75_000;
const TAB_ID = /^[A-Za-z0-9_-]{8,64}$/;

export async function readState(db, k) {
  const row = await db.prepare("SELECT v FROM state WHERE k = ?1").bind(k).first();
  return row ? JSON.parse(row.v) : null;
}

export async function writeState(db, k, value) {
  const at = nowIso();
  await db
    .prepare(
      `INSERT INTO state (k, v, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at`,
    )
    .bind(k, JSON.stringify({ ...value, at }), at)
    .run();
}

/** Body (validated by the caller): `{ host, stage, detail?, percent? }`. */
export function writeBoot(db, boot) {
  return writeState(db, "boot", boot);
}

/**
 * The start-up the page should show: the latest report, if it is recent (a failure: until the next
 * start) and came after the server that is registered now.
 */
export async function currentBoot(db, registered) {
  const boot = await readState(db, "boot");
  if (!boot) return null;
  const at = Date.parse(boot.at);
  if (boot.stage !== "failed") {
    if (!(Date.now() - at < BOOT_FRESH_MS)) return null;
    const log = await readState(db, `server_log:${boot.host || "colab"}`);
    if (log && log.status && log.status !== "RUNNING" && Date.parse(log.updated_at) >= at) return null;
  } else {
    if (!(Date.now() - at < FAILED_BOOT_FRESH_MS)) return null;
    if (/^stopped in the colab notebook\.?$/i.test((boot.detail || "").trim())) return null;
  }
  if (registered && Date.parse(registered.at) >= at) return null;
  return {
    host: "colab",
    stage: boot.stage,
    detail: boot.detail ?? null,
    percent: boot.percent ?? null,
    at: boot.at,
  };
}

/** A server registered or signed off: its start-up is over, so its progress report goes. */
export async function endBoot(db, host = "colab", { keepFailed = false } = {}) {
  await db
    .prepare(`DELETE FROM state WHERE k = 'boot'${keepFailed ? " AND json_extract(v, '$.stage') IS NOT 'failed'" : ""}`)
    .run();
}

/** Why the server stopped: `{ reason, detail, uptime_s, idle_minutes, host }`. */
export function writeStop(db, stop) {
  return writeState(db, "server_stop", stop);
}

export async function clearStop(db) {
  await db.prepare("DELETE FROM state WHERE k = 'server_stop'").run();
}

/** Remember measured GPU context fit and vision check per Colab profile_id. */
export async function rememberColabFit(db, { profile_id, num_ctx, quant, vision, num_batch }) {
  if (!profile_id || !num_ctx || !quant) return;
  const existing = (await readState(db, "colab_fit")) ?? {};
  const entries = existing.profiles && typeof existing.profiles === "object" ? { ...existing.profiles } : {};
  entries[profile_id] = { num_ctx, quant, vision: vision === true, num_batch: num_batch ?? 128, at: nowIso() };
  // Keep only the 12 most recent profiles to keep D1 state compact.
  const trimmed = Object.fromEntries(
    Object.entries(entries)
      .sort((a, b) => Date.parse(b[1]?.at ?? 0) - Date.parse(a[1]?.at ?? 0))
      .slice(0, 12),
  );
  await writeState(db, "colab_fit", { profiles: trimmed });
}

export async function readColabFit(db, { profile_id, quant, num_batch }) {
  if (!profile_id) return null;
  const saved = await readState(db, "colab_fit");
  const entry = saved?.profiles?.[profile_id];
  if (!entry) return null;
  if (quant && entry.quant !== quant) return null;
  if (num_batch && entry.num_batch !== num_batch) return null;
  return { num_ctx: entry.num_ctx, vision: entry.vision === true };
}

/** POST /v1/server/shutdown: asks the running Colab notebook to stop. */
export async function requestShutdown({ env }) {
  const registered = await readTarget(env.DB);
  if (!registered) throw new HttpError(409, "offline", "No model server is running.");
  if (!registered.control) {
    throw new HttpError(409, "unsupported", "This server can't be shut down from here. Stop it in its Colab notebook.");
  }
  await writeState(env.DB, "shutdown", { target: registered.target });
  return Response.json({ ok: true, shutdown: "requested" });
}

/** True when a shutdown was requested for the server at `target`. */
export async function shutdownRequested(db, target) {
  if (!target) return false;
  const request = await readState(db, "shutdown");
  return request?.target === target;
}

/** A new registration from `target` starts it afresh: an older request to stop it is spent. */
export async function clearShutdown(db, target) {
  if (await shutdownRequested(db, target)) await db.prepare("DELETE FROM state WHERE k = 'shutdown'").run();
}

/** POST /v1/server/presence: records an open or closing website tab for optional auto-disconnect. */
export async function recordPresence({ env, request }) {
  const body = await readJsonObject(request, 1024);
  const tabId = body.tab_id;
  const state = body.state;
  if (typeof tabId !== "string" || !TAB_ID.test(tabId)) throw badRequest("Invalid tab_id.");
  if (state !== "open" && state !== "closed") throw badRequest('state must be "open" or "closed".');
  const registered = await readTarget(env.DB);
  if (!registered?.target) return json({ ok: true, tracked: false });
  const now = Date.now();
  const existing = await readState(env.DB, "browser_presence");
  const tabs = existing?.target === registered.target && existing.tabs && typeof existing.tabs === "object" ? { ...existing.tabs } : {};
  tabs[tabId] = { state, at: now };
  const trimmed = Object.fromEntries(
    Object.entries(tabs)
      .filter(([, entry]) => entry && Number.isFinite(entry.at) && now - entry.at < 10 * 60_000)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, 20),
  );
  await writeState(env.DB, "browser_presence", { target: registered.target, tabs: trimmed, seen: true });
  return json({ ok: true, tracked: true });
}

export async function clearPresence(db) {
  await db.prepare("DELETE FROM state WHERE k = 'browser_presence'").run();
}

function browserClosedShutdown(presence, target, now = Date.now()) {
  if (!presence || !presence.seen || presence.target !== target || !presence.tabs || typeof presence.tabs !== "object") return false;
  const entries = Object.values(presence.tabs).filter((e) => e && Number.isFinite(e.at));
  if (!entries.length) return false;
  let newestClosed = 0;
  for (const entry of entries) {
    if (entry.state === "open" && now - entry.at < PRESENCE_STALE_MS) return false;
    if (entry.state === "closed" && entry.at > newestClosed) newestClosed = entry.at;
  }
  if (newestClosed && now - newestClosed < PRESENCE_CLOSE_GRACE_MS) return false;
  return true;
}

/**
 * GET /_relay/command?target=…: what the Colab notebook should do next.
 */
export async function commandFor(db, env, target, { profileId = null, quant = null, numBatch = null, activeGenerations = [] } = {}) {
  const [current, requested, preferences, selection] = await Promise.all([
    readTarget(db),
    shutdownRequested(db, target),
    readPreferences(db, env),
    readModelSelection(db),
  ]);
  const idle_minutes = preferences.idle_minutes ?? DEFAULT_IDLE_MINUTES;
  const desired_profile = selection.colab_profile || "auto";
  const known_fit = profileId ? await readColabFit(db, { profile_id: profileId, quant, num_batch: numBatch }) : null;
  if (!current) return { shutdown: false, reason: null, registered: false, idle_minutes, desired_profile, ...(known_fit ? { known_fit } : {}) };
  if (target && current.target !== target) return { shutdown: true, reason: "replaced", registered: false, idle_minutes, desired_profile };
  const modelSwitch = await readModelSwitch(db, target || current.target);
  const stop_generations = [];
  let lockHolder = null;
  if (activeGenerations.length && target && current.target === target) {
    lockHolder = await readState(db, "gen_lock");
    if (lockHolder && activeGenerations.includes(lockHolder.owner)) {
      if (lockHolder.stop || requested) stop_generations.push(lockHolder.owner);
      else {
        const at = nowIso();
        await db
          .prepare("UPDATE state SET v = json_set(v, '$.heartbeat', ?1), updated_at = ?1 WHERE k = 'gen_lock' AND json_extract(v, '$.owner') = ?2")
          .bind(at, lockHolder.owner)
          .run()
          .catch(() => {});
      }
    }
  }
  let autoClose = false;
  const switching = modelSwitch?.state === "requested" || modelSwitch?.state === "switching";
  if (!requested && !switching && preferences.disconnect_on_close === true && target && current.target === target && !activeGenerations.length) {
    const [presence, holder, mode, activeImage] = await Promise.all([
      readState(db, "browser_presence"),
      lockHolder ? Promise.resolve(lockHolder) : readState(db, "gen_lock"),
      readMode(db, current),
      db.prepare("SELECT 1 FROM images WHERE status IN ('queued', 'running') LIMIT 1").first().catch(() => null),
    ]);
    const lockActive = Boolean(holder && holder.heartbeat && Date.now() - Date.parse(holder.heartbeat) < 2 * 60_000);
    if (!lockActive && !activeImage && mode.current !== "images" && mode.requested !== "images" && browserClosedShutdown(presence, target)) autoClose = true;
  }
  const images = requested || autoClose ? {} : await imageCommand(db, current, target);
  const shutdown = requested || autoClose;
  const reason = requested ? "requested" : autoClose ? "browser_closed" : null;
  const switch_profile = !shutdown && !activeGenerations.length && !images.job && modelSwitch?.state === "requested" && modelSwitch.profile
    ? modelSwitch.profile
    : null;
  return {
    shutdown,
    reason,
    registered: Boolean(target && current.target === target),
    idle_minutes,
    desired_profile,
    ...(switch_profile ? { switch_profile } : {}),
    ...(stop_generations.length ? { stop_generations } : {}),
    ...(known_fit ? { known_fit } : {}),
    ...images,
  };
}

// ---------------------------------------------------------------- check-ins and the idle countdown

export async function recordIdle(db, target, idleSeconds, tunnel = null) {
  await writeState(db, "server_idle", { target, idle_s: idleSeconds, ...(tunnel ? { tunnel } : {}) });
}

export async function freshCheckin(db, registered) {
  if (!registered?.target) return false;
  const idle = await readState(db, "server_idle");
  if (!idle || idle.target !== registered.target) return false;
  const age = Date.now() - Date.parse(idle.at);
  return age >= 0 && age < (idle.tunnel === "reconnecting" ? RECONNECT_FRESH_MS : CHECKIN_FRESH_MS);
}

export async function idleShutdownAt(db, registered, idleMinutes, busy) {
  if (!registered?.control || !idleMinutes || busy) return null;
  const idle = await readState(db, "server_idle");
  if (!idle || idle.target !== registered.target) return null;
  const at = Date.parse(idle.at) + (idleMinutes * 60 - idle.idle_s) * 1000;
  return new Date(Math.max(at, Date.now())).toISOString();
}
