// The Colab model server that registered last (D1 `state` row k='target'): its tunnel URL, and
// what it reported about itself — context size, model size, vision, quantization, remote controls
// and per-run web/control keys — so the relay follows the live server without a redeploy.

import { settings } from "./config.js";
import { nowIso } from "./util.js";

const KEY = "target";
export const validModelSize = (value) => typeof value === "string" && /^[1-9][0-9]?B$/.test(value);
export const validGpuName = (value) => typeof value === "string" && value.trim().length >= 1 && value.trim().length <= 80 && /^[A-Za-z0-9 ._()+/-]+$/.test(value.trim());
export const validModelName = (value) => typeof value === "string" && value.trim().length >= 1 && value.trim().length <= 80 && /^[A-Za-z0-9 ._()+/-]+$/.test(value.trim());
export const validModelAuthor = (value) => typeof value === "string" && value.trim().length >= 1 && value.trim().length <= 64 && /^[A-Za-z0-9._-]+$/.test(value.trim());
export const HOSTS = ["colab"];
export const validBatch = (value) => Number.isInteger(value) && value >= 32 && value <= 2048;
export const validProfileId = (value) => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
export const validInferenceTransport = (value) => value === "jobs-v1";
export const validJobLegSeconds = (value) => value === 120 || value === 300;

/**
 * @returns {Promise<{target: string, at: string, host?: string, num_ctx?: number, vision?: boolean,
 *   quant?: string, control?: boolean, control_key?: string, web_key?: string} | null>}
 */
export async function readTarget(db) {
  const row = await db.prepare("SELECT v FROM state WHERE k = ?1").bind(KEY).first();
  return row ? JSON.parse(row.v) : null;
}

export async function writeTarget(db, { target, host, num_ctx, vision, quant, control, num_batch, profile_id, inference_transport, job_max_leg_seconds, job_control, control_key, model_size, gpu_name, model_name, model_author, thinking, web_key }) {
  const value = {
    target,
    at: nowIso(),
    host: host || "colab",
    ...(validModelSize(model_size) ? { model_size } : {}),
    ...(validGpuName(gpu_name) ? { gpu_name: gpu_name.trim() } : {}),
    ...(validModelName(model_name) ? { model_name: model_name.trim() } : {}),
    ...(validModelAuthor(model_author) ? { model_author: model_author.trim() } : {}),
    ...(num_ctx ? { num_ctx } : {}),
    ...(vision ? { vision: true } : {}),
    ...(quant ? { quant } : {}),
    ...(control ? { control: true } : {}),
    ...(validBatch(num_batch) ? { num_batch } : {}),
    ...(validProfileId(profile_id) ? { profile_id } : {}),
    ...(validInferenceTransport(inference_transport) ? { inference_transport } : {}),
    ...(validJobLegSeconds(job_max_leg_seconds) ? { job_max_leg_seconds } : {}),
    ...(job_control === true ? { job_control: true } : {}),
    ...(validControlKey(control_key) ? { control_key } : {}),
    ...(typeof thinking === "boolean" ? { thinking } : {}),
    // The notebook's key for its web route (colab-web.py). Never sent to a browser.
    ...(validWebKey(web_key) ? { web_key } : {}),
  };
  await db
    .prepare(
      `INSERT INTO state (k, v, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at`,
    )
    .bind(KEY, JSON.stringify(value), value.at)
    .run();
  return value;
}

/** Forgets the server if `target` is still the one registered (a newer server is left alone). */
export async function clearTarget(db, target) {
  const current = await readTarget(db);
  if (!current || current.target !== target) return false;
  await db.prepare("DELETE FROM state WHERE k = ?1 AND v = ?2").bind(KEY, JSON.stringify(current)).run();
  return true;
}

/** The server to talk to: what it registered, falling back to the deployment's defaults. */
export function serverInfo(env, registered) {
  const config = settings(env);
  return {
    host: "colab",
    gpuName: validGpuName(registered?.gpu_name) ? registered.gpu_name.trim() : null,
    modelName: validModelName(registered?.model_name) ? registered.model_name.trim() : null,
    modelAuthor: validModelAuthor(registered?.model_author) ? registered.model_author.trim() : null,
    numCtx: registered?.num_ctx ?? config.numCtx,
    vision: registered?.vision === true,
    quant: registered?.quant ?? null,
    control: registered?.control === true,
    numBatch: validBatch(registered?.num_batch) ? registered.num_batch : 512,
    profileId: validProfileId(registered?.profile_id) ? registered.profile_id : null,
    inferenceTransport: validInferenceTransport(registered?.inference_transport) ? registered.inference_transport : null,
  };
}

/** A notebook's per-run key for its /_web/fetch route: 43-128 URL-safe characters. */
export function validWebKey(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43,128}$/.test(value);
}

/** A notebook's per-run key for its /_jobs/control route (OpenCode queue): 64 hex characters. */
export function validControlKey(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
