// The key-protected relay surface the Colab notebook and raw Ollama clients use. Its contract
// keeps plain-text errors and register answers {"ok":true,…}.
//
//   POST /_relay/register    { target, host?, model_size?, num_ctx?, vision?, quant?, control?, control_key?, web_key?, ... }
//   POST /_relay/unregister  { target, reason?, detail?, uptime_s?, idle_minutes? }
//   POST /_relay/progress    { host, stage, detail?, percent? }
//   POST /_relay/log         bounded operational log batches
//   GET  /_relay/command?target=…&idle=…&tunnel=…&active_generation=…&profile_id=…
//   POST /_relay/mode        { target, mode, state, detail?, percent? }
//   POST /_relay/image-progress  { id, step }  → { ok, cancel }
//   POST /_relay/image-result?id=…&kind=thumb|full|error
//   GET  /_relay/status      → the registered server
//   *    /api/*              → streamed through to the registered Ollama server

import { hasRelayKey } from "./auth.js";
import { settings } from "./config.js";
import { HttpError, readJsonObject, text } from "./http.js";
import {
  BOOT_STAGES,
  STOP_REASONS,
  clearPresence,
  clearShutdown,
  clearStop,
  commandFor,
  endBoot,
  readState,
  recordIdle,
  rememberColabFit,
  writeBoot,
  writeState,
  writeStop,
} from "./server-control.js";
import {
  HOSTS,
  clearTarget,
  readTarget,
  validBatch,
  validControlKey,
  validGpuName,
  validGpuVramGib,
  validInferenceTransport,
  validJobLegSeconds,
  validModelAuthor,
  validModelFamily,
  validModelName,
  validModelSize,
  validProfileId,
  validProfileKey,
  validWebKey,
  writeTarget,
} from "./target.js";
import { rawBatchDefault } from "./raw-options.js";
import { eligibleJobPayload, jobResponse } from "./jobs-transport.js";
import { reportImageProgress, reportImageResult, reportMode, resetForNewServer } from "./images.js";
import { reportNotebookLog } from "./notebook-log.js";
import { reportModelSwitch } from "./models.js";
import { recordCuBoot, recordCuCheckin, recordCuRegister, recordCuUnregister, validRunId, validUptimeSeconds } from "./compute-units.js";

const QUANT = /^[A-Za-z0-9_.-]{1,40}$/;
const MAX_DETAIL_CHARS = 200;
const GEN_OWNER = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** Handles /_relay/* and /api/*. */
export async function handleRelay(request, env, url, ctx = null) {
  const config = settings(env);
  if (!(await hasRelayKey(request, config.relayKey))) return text("unauthorized\n", 401);

  const post = (handler) => (request.method === "POST" ? handler(request, env, config) : text("method not allowed\n", 405));
  switch (url.pathname) {
    case "/_relay/register":
      return post(register);
    case "/_relay/unregister":
      return post(unregister);
    case "/_relay/progress":
      return post(progress);
    case "/_relay/log":
      return post(reportNotebookLog);
    case "/_relay/mode":
      return post(reportMode);
    case "/_relay/model-status":
      return post(reportModelSwitch);
    case "/_relay/image-progress":
      return post(reportImageProgress);
    case "/_relay/image-result":
      return request.method === "POST" ? reportImageResult(request, env, url) : text("method not allowed\n", 405);
    case "/_relay/command": {
      const target = url.searchParams.get("target");
      const idle = Number(url.searchParams.get("idle"));
      const tunnel = url.searchParams.get("tunnel") === "reconnecting" ? "reconnecting" : null;
      const runIdRaw = url.searchParams.get("run_id");
      const uptimeRaw = url.searchParams.has("uptime") ? Number(url.searchParams.get("uptime")) : null;
      if (target && url.searchParams.has("idle") && Number.isInteger(idle) && idle >= 0) await recordIdle(env.DB, target, idle, tunnel);
      if (target) {
        await recordCuCheckin(env.DB, {
          target,
          run_id: validRunId(runIdRaw) ? runIdRaw : null,
          uptime_s: uptimeRaw != null && validUptimeSeconds(uptimeRaw) ? uptimeRaw : null,
        }).catch((err) => console.error("cu checkin failed:", err));
      }
      const activeGenerations = url.searchParams.getAll("active_generation").filter((id) => GEN_OWNER.test(id)).slice(0, 8);
      const profileId = url.searchParams.get("profile_id");
      const quant = url.searchParams.get("quant");
      const numBatchRaw = Number(url.searchParams.get("num_batch"));
      return Response.json(
        await commandFor(env.DB, env, target, {
          profileId: validProfileId(profileId) ? profileId : null,
          quant: typeof quant === "string" && QUANT.test(quant) ? quant : null,
          numBatch: validBatch(numBatchRaw) ? numBatchRaw : null,
          activeGenerations,
        }),
      );
    }
    case "/_relay/status":
      return Response.json((await readTarget(env.DB)) ?? {});
  }
  if (url.pathname.startsWith("/api/")) return proxy(request, env, url, ctx);
  return text("not found\n", 404);
}

/** The JSON body, or null when it isn't a JSON object (each endpoint answers that its own way). */
async function body(request) {
  try {
    return await readJsonObject(request);
  } catch (err) {
    if (err instanceof HttpError) return null;
    throw err;
  }
}

async function register(request, env, config) {
  const fields = await body(request);
  if (!fields) return text("bad target\n", 400);
  const {
    target,
    host,
    num_ctx,
    vision,
    quant,
    control,
    mode,
    num_batch,
    profile_id,
    profile_key,
    gpu_vram_gib,
    inference_transport,
    job_max_leg_seconds,
    job_control,
    control_key,
    model_size,
    gpu_name,
    model_name,
    model_author,
    model_family,
    web_key,
    run_id,
    uptime_s,
  } = fields;
  if (typeof target !== "string" || !config.targetPattern.test(target)) return text("bad target\n", 400);
  if (host != null && !HOSTS.includes(host)) return text("bad host\n", 400);
  if (num_ctx != null && !(Number.isInteger(num_ctx) && num_ctx >= 2048 && num_ctx <= 262_144)) {
    return text("bad num_ctx\n", 400);
  }
  if (vision != null && typeof vision !== "boolean") return text("bad vision\n", 400);
  if (model_size != null && !validModelSize(model_size)) return text("bad model_size\n", 400);
  if (gpu_name != null && !validGpuName(gpu_name)) return text("bad gpu_name\n", 400);
  if (model_name != null && !validModelName(model_name)) return text("bad model_name\n", 400);
  if (model_author != null && !validModelAuthor(model_author)) return text("bad model_author\n", 400);
  if (model_family != null && !validModelFamily(model_family)) return text("bad model_family\n", 400);
  if (quant != null && !(typeof quant === "string" && QUANT.test(quant))) return text("bad quant\n", 400);
  if (control != null && typeof control !== "boolean") return text("bad control\n", 400);
  if (mode != null && mode !== "chat" && mode !== "images") return text("bad mode\n", 400);
  if (num_batch != null && !validBatch(num_batch)) return text("bad num_batch\n", 400);
  if (profile_id != null && !validProfileId(profile_id)) return text("bad profile_id\n", 400);
  if (profile_key != null && !validProfileKey(profile_key)) return text("bad profile_key\n", 400);
  if (gpu_vram_gib != null && !validGpuVramGib(gpu_vram_gib)) return text("bad gpu_vram_gib\n", 400);
  if (inference_transport != null && !validInferenceTransport(inference_transport)) return text("bad inference_transport\n", 400);
  if (job_max_leg_seconds != null && !validJobLegSeconds(job_max_leg_seconds)) return text("bad job_max_leg_seconds\n", 400);
  if (job_control != null && typeof job_control !== "boolean") return text("bad job_control\n", 400);
  if (control_key != null && !validControlKey(control_key)) return text("bad control_key\n", 400);
  if (web_key != null && !validWebKey(web_key)) return text("bad web_key\n", 400);
  await writeTarget(env.DB, {
    target,
    host: "colab",
    num_ctx,
    vision,
    quant,
    control,
    num_batch,
    profile_id,
    profile_key,
    gpu_vram_gib,
    inference_transport,
    job_max_leg_seconds,
    job_control,
    control_key,
    model_size,
    gpu_name,
    model_name,
    model_author,
    model_family,
    web_key,
  });
  if (mode === "images") {
    await writeState(env.DB, "server_mode", { target, mode: "images", state: "ready", detail: null, percent: null });
    await writeState(env.DB, "mode_request", { target, mode: "images" });
  } else {
    await resetForNewServer(env.DB);
  }
  await Promise.all([clearShutdown(env.DB, target), endBoot(env.DB, "colab"), clearStop(env.DB), clearPresence(env.DB)]);
  if (profile_id) await rememberColabFit(env.DB, { profile_id, num_ctx, quant, vision, num_batch });
  await recordCuRegister(env.DB, {
    target,
    gpu_name: validGpuName(gpu_name) ? gpu_name.trim() : null,
    gpu_vram_gib: validGpuVramGib(gpu_vram_gib) ? gpu_vram_gib : null,
    run_id: validRunId(run_id) ? run_id : null,
    uptime_s: uptime_s != null && validUptimeSeconds(uptime_s) ? uptime_s : null,
  }).catch((err) => console.error("cu register failed:", err));
  return Response.json({ ok: true, target });
}

function cleanDetail(detail) {
  return detail?.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_DETAIL_CHARS) || null;
}

async function unregister(request, env) {
  const fields = await body(request);
  if (!fields || typeof fields.target !== "string") return text("bad target\n", 400);
  const { reason, detail, uptime_s, idle_minutes, run_id } = fields;
  if (reason != null && !STOP_REASONS.includes(reason)) return text("bad reason\n", 400);
  if (detail != null && typeof detail !== "string") return text("bad detail\n", 400);
  if (uptime_s != null && !(Number.isFinite(uptime_s) && uptime_s >= 0 && uptime_s <= 7 * 24 * 3600)) return text("bad uptime_s\n", 400);
  if (idle_minutes != null && !(Number.isInteger(idle_minutes) && idle_minutes > 0 && idle_minutes <= 24 * 60)) return text("bad idle_minutes\n", 400);
  const current = await readTarget(env.DB);
  const removed = await clearTarget(env.DB, fields.target);
  if (removed) {
    await endBoot(env.DB, "colab", { keepFailed: true });
    await recordCuUnregister(env.DB, {
      target: fields.target,
      run_id: validRunId(run_id) ? run_id : null,
      uptime_s: uptime_s != null && validUptimeSeconds(uptime_s) ? uptime_s : null,
      reason: reason || "stopped",
    }).catch((err) => console.error("cu unregister failed:", err));
  }
  if (reason && (removed || !current)) {
    await writeStop(env.DB, {
      reason,
      detail: cleanDetail(detail),
      uptime_s: uptime_s == null ? null : Math.round(uptime_s),
      idle_minutes: reason === "idle" ? idle_minutes ?? null : null,
      host: "colab",
    });
  }
  return Response.json({ ok: true, removed });
}

async function progress(request, env) {
  const fields = await body(request);
  if (!fields) return text("bad progress\n", 400);
  const { host, stage, detail, percent } = fields;
  if (!HOSTS.includes(host)) return text("bad host\n", 400);
  if (!BOOT_STAGES.includes(stage)) return text("bad stage\n", 400);
  if (detail != null && typeof detail !== "string") return text("bad detail\n", 400);
  if (percent != null && !(Number.isInteger(percent) && percent >= 0 && percent <= 100)) return text("bad percent\n", 400);
  const clean = detail?.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, MAX_DETAIL_CHARS) || null;
  await writeBoot(env.DB, { host: "colab", stage, detail: clean, percent: percent ?? null });
  await recordCuBoot(env.DB, { stage }).catch((err) => console.error("cu boot failed:", err));
  if (stage === "failed") {
    const stop = await readState(env.DB, "server_stop");
    if (!(stop && stop.reason !== "start_failed" && Date.now() - Date.parse(stop.at) < 2 * 60_000)) {
      const manualStop = /^stopped in the colab notebook\.?$/i.test(clean || "");
      await writeStop(env.DB, { reason: manualStop ? "terminated" : "start_failed", detail: clean, uptime_s: null, idle_minutes: null, host: "colab" });
    }
  }
  return Response.json({ ok: true });
}

/** Streams the request through to the registered Ollama server, minus the relay key and host. */
async function proxy(request, env, url, ctx) {
  const registered = await readTarget(env.DB);
  if (!registered) return text("no model server registered yet\n", 503);

  const headers = new Headers(request.headers);
  headers.delete("x-relay-key");
  headers.delete("host");
  let upstream;
  try {
    const outgoing = await rawBatchDefault(request, registered.num_batch, undefined, {
      bufferWithoutBatch: validInferenceTransport(registered.inference_transport),
      modelFamily: registered.model_family,
    });
    if (outgoing.changed) headers.delete("content-length");
    const jobPayload = validInferenceTransport(registered.inference_transport) ? eligibleJobPayload(request, outgoing.body) : null;
    if (jobPayload) {
      return await jobResponse({
        target: registered.target,
        path: url.pathname,
        payload: jobPayload,
        signal: request.signal,
        reloadTarget: async () => (await readTarget(env.DB))?.target ?? null,
        waitUntil: ctx ? (promise) => ctx.waitUntil(promise) : null,
      });
    }
    upstream = await fetch(registered.target + url.pathname + url.search, {
      method: request.method,
      headers,
      body: ["GET", "HEAD"].includes(request.method) ? undefined : outgoing.body,
      signal: request.signal,
    });
  } catch {
    return text("model server unreachable\n", 502);
  }
  return new Response(upstream.body, { status: upstream.status, headers: upstream.headers });
}
