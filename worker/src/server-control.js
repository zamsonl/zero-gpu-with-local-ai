// What the page knows about the Colab model server beyond "is it up": start-up progress
// (D1 `state` row k='boot'), shutdown requests (k='shutdown'), latest check-in (k='server_idle'),
// why the last server stopped (k='server_stop'), and remembered GPU fit per profile (k='colab_fit').

import { HttpError } from "./http.js";
import { imageCommand } from "./images.js";
import { readPreferences, DEFAULT_IDLE_MINUTES } from "./preferences.js";
import { readTarget } from "./target.js";
import { nowIso } from "./util.js";

export const BOOT_STAGES = ["installing", "downloading", "loading", "connecting", "failed"];
// A notebook reports at least every 30 s while it starts; older news means it stopped reporting.
// A failed start-up is the exception: it stays on the page until the next start.
const BOOT_FRESH_MS = 10 * 60_000;
// A running notebook polls /_relay/command every ~10 s. A check-in this recent means it is alive even
// when its tunnel doesn't answer; one replacing its tunnel counts for longer.
export const CHECKIN_FRESH_MS = 90_000;
const RECONNECT_FRESH_MS = 5 * 60_000;
// Why a server stopped, as its notebook says when it signs off (POST /_relay/unregister).
export const STOP_REASONS = ["idle", "requested", "replaced", "runtime_limit", "tunnel_failed", "crashed", "terminated"];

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
  if (boot.stage !== "failed" && !(Date.now() - at < BOOT_FRESH_MS)) return null;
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

/**
 * GET /_relay/command?target=…: what the Colab notebook should do next.
 */
export async function commandFor(db, env, target, { profileId = null, quant = null, numBatch = null, activeGenerations = [] } = {}) {
  const [current, requested, preferences] = await Promise.all([
    readTarget(db),
    shutdownRequested(db, target),
    readPreferences(db, env),
  ]);
  const idle_minutes = preferences.idle_minutes ?? DEFAULT_IDLE_MINUTES;
  const known_fit = profileId ? await readColabFit(db, { profile_id: profileId, quant, num_batch: numBatch }) : null;
  if (!current) return { shutdown: false, reason: null, registered: false, idle_minutes, ...(known_fit ? { known_fit } : {}) };
  if (target && current.target !== target) return { shutdown: true, reason: "replaced", registered: false, idle_minutes };
  const stop_generations = [];
  if (activeGenerations.length && target && current.target === target) {
    const holder = await readState(db, "gen_lock");
    if (holder && activeGenerations.includes(holder.owner)) {
      if (holder.stop || requested) stop_generations.push(holder.owner);
      else {
        const at = nowIso();
        await db
          .prepare("UPDATE state SET v = json_set(v, '$.heartbeat', ?1), updated_at = ?1 WHERE k = 'gen_lock' AND json_extract(v, '$.owner') = ?2")
          .bind(at, holder.owner)
          .run()
          .catch(() => {});
      }
    }
  }
  const images = requested ? {} : await imageCommand(db, current, target);
  return {
    shutdown: requested,
    reason: requested ? "requested" : null,
    registered: Boolean(target && current.target === target),
    idle_minutes,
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
