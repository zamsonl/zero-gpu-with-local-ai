// GET /v1/config and GET /v1/status.
//
// Both report what the Colab server that registered last said about itself, falling back to the
// deployment's defaults before any has. Status adds how far a starting notebook has got, whether a
// shutdown is pending, and why the last server stopped (`last_stop`).
//
// `server`: "ready" | "idle" (up, model not loaded) | "images" | "reconnecting" (the tunnel doesn't
// answer but the notebook checked in moments ago) | "offline" | "unregistered".

import { settings } from "./config.js";
import { json } from "./http.js";
import { readActiveLock } from "./lock.js";
import { findLoadedModel, getJson } from "./ollama.js";
import { DEFAULT_IDLE_MINUTES, readPreferences } from "./preferences.js";
import { currentBoot, freshCheckin, idleShutdownAt, readState, shutdownRequested } from "./server-control.js";
import { readTarget, serverInfo, validBatch, validGpuVramGib, validProfileId, validProfileKey, validModelSize } from "./target.js";
import { readMode } from "./images.js";
import { readModelSelection, readModelSwitch, resolveRuntimeTarget } from "./models.js";
import { readComputeUnitsStatus } from "./compute-units.js";

const PROBE_TIMEOUT_MS = 6_000;

/** The Colab link from Settings, or the deployment's COLAB_URL default. */
function launchUrls(env, preferences) {
  const { colabUrl } = settings(env);
  return { colab_url: preferences?.colab_url || colabUrl || "" };
}

function describeServer(env, registered) {
  const { host, gpuName, modelName, modelAuthor, numCtx, vision, quant, control, profileKey, gpuVramGib } = serverInfo(env, registered);
  return {
    ...(validModelSize(registered?.model_size) ? { model_size: registered.model_size } : {}),
    ...(gpuName ? { gpu_name: gpuName } : {}),
    ...(modelName ? { model_name: modelName } : {}),
    ...(modelAuthor ? { model_author: modelAuthor } : {}),
    num_ctx: numCtx,
    host,
    vision,
    quant,
    can_shut_down: control,
    ...(validBatch(registered?.num_batch) ? { num_batch: registered.num_batch } : {}),
    ...(validProfileId(registered?.profile_id) ? { profile_id: registered.profile_id } : {}),
    ...(validProfileKey(profileKey) ? { profile_key: profileKey } : {}),
    ...(validGpuVramGib(gpuVramGib) ? { gpu_vram_gib: gpuVramGib } : {}),
  };
}

export async function getConfig({ env }) {
  const { model, modelLabel, authMode } = settings(env);
  const [registered, preferences, selection] = await Promise.all([
    readTarget(env.DB).catch(() => null),
    readPreferences(env.DB, env),
    readModelSelection(env.DB),
  ]);
  const resolved = resolveRuntimeTarget(env, registered, selection);
  return json({
    model,
    model_label: modelLabel,
    ...describeServer(env, resolved.registered),
    selected_model: resolved.selectedModel,
    colab_profile: resolved.colabProfile,
    active_backend: resolved.backend,
    ...launchUrls(env, preferences),
    auth_mode: authMode,
  });
}

const STOP_FRESH_MS = 24 * 3600_000;

async function lastStop(env, registered) {
  const stop = await readState(env.DB, "server_stop");
  if (!stop || !(Date.now() - Date.parse(stop.at) < STOP_FRESH_MS)) return null;
  if (!(registered && Date.parse(registered.at) > Date.parse(stop.at))) {
    return {
      reason: stop.reason,
      detail: stop.detail ?? null,
      at: stop.at,
      ...(stop.uptime_s != null ? { uptime_s: stop.uptime_s } : {}),
      ...(stop.idle_minutes != null ? { idle_minutes: stop.idle_minutes } : {}),
    };
  }
  return null;
}

/** Always 200: a failure anywhere along the way reports the server as offline. */
export async function getStatus({ env }) {
  const { model } = settings(env);
  let registered = null;
  let busy = null;
  let preferences = null;
  let boot = null;
  let stopping = false;
  let idleAt = null;
  let idleMinutes = DEFAULT_IDLE_MINUTES;
  let mode = null;
  let imagesWaiting = 0;
  let selection = { selected_model: "auto", colab_profile: "auto" };
  let modelSwitch = null;
  let lookupFailed = false;
  try {
    [registered, busy, preferences, selection] = await Promise.all([
      readTarget(env.DB),
      readActiveLock(env.DB),
      readPreferences(env.DB, env),
      readModelSelection(env.DB),
    ]);
    [boot, stopping, modelSwitch] = await Promise.all([
      currentBoot(env.DB, registered),
      shutdownRequested(env.DB, registered?.target),
      readModelSwitch(env.DB, registered?.target ?? null),
    ]);
    idleMinutes = preferences.idle_minutes ?? DEFAULT_IDLE_MINUTES;
    [mode, imagesWaiting] = await Promise.all([
      readMode(env.DB, registered),
      env.DB.prepare("SELECT COUNT(*) AS n FROM images WHERE status IN ('queued', 'running')").first("n"),
    ]);
    idleAt = await idleShutdownAt(env.DB, registered, idleMinutes, busy);
  } catch (err) {
    console.error("status lookup failed:", err);
    lookupFailed = true;
  }
  const resolved = resolveRuntimeTarget(env, registered, selection);
  const report = (server, fields = {}) =>
    json({
      server,
      model,
      ...describeServer(env, resolved.registered),
      selected_model: resolved.selectedModel,
      colab_profile: resolved.colabProfile,
      active_backend: resolved.backend,
      model_switch: modelSwitch,
      target_registered_at: null,
      loaded_ctx: null,
      busy: null,
      boot,
      shutting_down: stopping,
      idle_shutdown_at: idleAt,
      idle_minutes: idleMinutes,
      mode,
      images_waiting: imagesWaiting,
      last_stop: null,
      ...launchUrls(env, preferences),
      ...fields,
    });
  const stopped = () =>
    lastStop(env, registered).catch((err) => {
      console.error("last stop lookup failed:", err);
      return null;
    });

  if (lookupFailed) return report("offline", { compute_units: null });

  let colabServer = "unregistered";
  let colabLoadedCtx = null;
  if (registered) {
    const [version, ps] = await Promise.all([
      getJson(registered.target, "/api/version", PROBE_TIMEOUT_MS),
      getJson(registered.target, "/api/ps", PROBE_TIMEOUT_MS),
    ]);
    if (!version) {
      colabServer = (await freshCheckin(env.DB, registered).catch(() => false)) ? "reconnecting" : "offline";
    } else if (mode?.current === "images") {
      colabServer = "images";
    } else {
      const loaded = findLoadedModel(ps, model);
      colabServer = loaded ? "ready" : "idle";
      colabLoadedCtx = loaded?.context_length ?? null;
    }
  }
  const compute_units = await readComputeUnitsStatus(env.DB, { colabServer, boot }).catch((err) => {
    console.error("cu status lookup failed:", err);
    return null;
  });

  if (resolved.backend === "cloud") {
    return report(resolved.configured ? "ready" : "unregistered", {
      busy,
      colab_server: colabServer,
      colab_target: registered ? describeServer(env, registered) : null,
      colab_loaded_ctx: colabLoadedCtx,
      compute_units,
      target_registered_at: registered?.at ?? null,
      loaded_ctx: resolved.configured ? (resolved.registered?.num_ctx ?? null) : null,
      last_stop: colabServer === "unregistered" || colabServer === "offline" ? await stopped() : null,
    });
  }

  if (!registered) return report("unregistered", { busy, colab_server: colabServer, compute_units, last_stop: await stopped() });
  const fields = { target_registered_at: registered.at, busy, colab_server: colabServer, compute_units };
  if (colabServer === "offline") return report("offline", { ...fields, last_stop: await stopped() });
  if (colabServer !== "ready") return report(colabServer, fields);
  return report("ready", { ...fields, loaded_ctx: colabLoadedCtx });
}
