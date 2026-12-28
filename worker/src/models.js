// Model catalog (Colab GPU profiles + optional Cloud OpenAI-compatible APIs), persisted model
// selection (D1 state k='model_selection'), hot-switch status (k='model_switch'), and runtime
// resolution for inference endpoints.

import { recordCuCheckin } from "./compute-units.js";
import { HttpError, badRequest, json, readJsonObject } from "./http.js";
import { readActiveLock } from "./lock.js";
import { getJson } from "./ollama.js";
import { freshCheckin, readState, recordIdle, writeState } from "./server-control.js";
import { readTarget, validProfileId } from "./target.js";
import { nowIso } from "./util.js";

export const MODEL_SELECTION_KEY = "model_selection";
export const MODEL_SWITCH_KEY = "model_switch";
const SWITCH_STALE_MS = 30 * 60_000;
const SWITCH_READY_MS = 60_000;
const SWITCH_STATES = ["requested", "switching", "ready", "failed"];
const MAX_DETAIL_CHARS = 200;
const MODEL_PROBE_TIMEOUT_MS = 2_500;
const REGISTER_FRESH_MS = 90_000;

export const COLAB_MODELS = [
  {
    id: "auto",
    label: "Auto (Best for GPU)",
    display_name: "Auto (Muse Glimmer 1.5 30B)",
    author: "AtomicChat",
    model_size: "30B",
    quant: "Auto",
    vision: true,
    min_vram_gib: 10,
    gated: false,
    default_context: 262_144,
    description: "Picks Muse Glimmer 1.5 Q8_0 on 80–96 GB, Q6_K on 40 GB, IQ4_XS on L4, 9B Q6_K on T4.",
    recommended: true,
  },
  {
    id: "muse-q8",
    label: "Muse Glimmer 1.5 30B Q8_0",
    display_name: "Muse Glimmer 1.5 30B Uncensored",
    author: "AtomicChat",
    model_size: "30B",
    quant: "Q8_0",
    vision: true,
    min_vram_gib: 36,
    gated: false,
    default_context: 262_144,
    description: "Top coding & agent model (74.1% DeepSWE, 0.008 KL, 0% refusals, BF16 vision). A100 80 GB / G4.",
    recommended: true,
  },
  {
    id: "muse-q6",
    label: "Muse Glimmer 1.5 30B Q6_K",
    display_name: "Muse Glimmer 1.5 30B Uncensored",
    author: "AtomicChat",
    model_size: "30B",
    quant: "Q6_K",
    vision: true,
    min_vram_gib: 28,
    gated: false,
    default_context: 262_144,
    description: "Default for A100 40 GB: 96.85% BF16 top-1, 26.7 GB total, 256K ctx + BF16 vision.",
    recommended: true,
  },
  {
    id: "muse-q5",
    label: "Muse Glimmer 1.5 30B Q5_K_M",
    display_name: "Muse Glimmer 1.5 30B Uncensored",
    author: "AtomicChat",
    model_size: "30B",
    quant: "Q5_K_M",
    vision: true,
    min_vram_gib: 24,
    gated: false,
    default_context: 262_144,
    description: "Compact high-precision 30B + BF16 vision (96.1% top-1, 23.7 GB).",
  },
  {
    id: "muse-iq4",
    label: "Muse Glimmer 1.5 30B IQ4_XS",
    display_name: "Muse Glimmer 1.5 30B Uncensored",
    author: "AtomicChat",
    model_size: "30B",
    quant: "IQ4_XS",
    vision: true,
    min_vram_gib: 19,
    gated: false,
    default_context: 131_072,
    description: "Default for L4 24 GB: faster & more accurate than Q4_K_M (94.9% top-1, 19.1 GB + vision).",
  },
  {
    id: "muse-rco",
    label: "Muse Glimmer 1.5 30B RCO IQ3_S",
    display_name: "Muse Glimmer 1.5 30B Uncensored",
    author: "AtomicChat",
    model_size: "30B",
    quant: "IQ3_S_RCO",
    vision: false,
    min_vram_gib: 12,
    gated: false,
    default_context: 32_768,
    description: "T4 16 GB coding option: 10.65 GB text-only 30B (90% code top-1, 0.09 KL).",
  },
  {
    id: "hauhau-q8",
    label: "Qwen4 35B-A3B Balanced Q8_K_P",
    display_name: "Qwen4 35B-A3B Uncensored Balanced",
    author: "HauhauCS",
    model_size: "35B",
    quant: "Q8_K_P",
    vision: true,
    min_vram_gib: 55,
    gated: false,
    default_context: 262_144,
    description: "Highest quality Qwen4 (0/465 refusals, Dec MTP +13% speed, vision). A100 80 GB / G4.",
  },
  {
    id: "hauhau-q6",
    label: "Qwen4 35B-A3B Balanced Q6_K_P",
    display_name: "Qwen4 35B-A3B Uncensored Balanced",
    author: "HauhauCS",
    model_size: "35B",
    quant: "Q6_K_P",
    vision: true,
    min_vram_gib: 42,
    gated: false,
    default_context: 262_144,
    description: "Balanced near-Q8 quality with smaller VRAM footprint + vision. A100 80 GB / G4.",
  },
  {
    id: "hauhau-q5",
    label: "Qwen4 35B-A3B Balanced Q5_K_P",
    display_name: "Qwen4 35B-A3B Uncensored Balanced",
    author: "HauhauCS",
    model_size: "35B",
    quant: "Q5_K_P",
    vision: true,
    min_vram_gib: 30,
    gated: false,
    default_context: 262_144,
    description: "Default for A100 40 GB: custom K_P quant, 262K ctx, MTP speed, vision.",
  },
  {
    id: "hauhau-q4",
    label: "Qwen4 35B-A3B Balanced Q4_K_P",
    display_name: "Qwen4 35B-A3B Uncensored Balanced",
    author: "HauhauCS",
    model_size: "35B",
    quant: "Q4_K_P",
    vision: true,
    min_vram_gib: 24,
    gated: false,
    default_context: 262_144,
    description: "Compact Qwen4 Balanced with vision for 24–30 GB GPUs.",
  },
  {
    id: "openuncensored-q8",
    label: "OpenUncensored Qwen4 35B-A3B Q8_0",
    display_name: "Qwen4 35B-A3B Uncensored",
    author: "OpenUncensored",
    model_size: "35B",
    quant: "Q8_0",
    vision: true,
    min_vram_gib: 62,
    gated: false,
    default_context: 262_144,
    description: "Standard Q8_0 build with BF16 vision projector. A100 80 GB / G4.",
  },
  {
    id: "openuncensored-q6",
    label: "OpenUncensored Qwen4 35B-A3B Q6_K",
    display_name: "Qwen4 35B-A3B Uncensored",
    author: "OpenUncensored",
    model_size: "35B",
    quant: "Q6_K",
    vision: true,
    min_vram_gib: 48,
    gated: false,
    default_context: 262_144,
    description: "Standard Q6_K build with BF16 vision projector. A100 80 GB / G4.",
  },
  {
    id: "orcarouter-31g",
    label: "Orcarouter Qwen4 35B-A3B Mix-31G",
    display_name: "Qwen4 35B-A3B Abliterated",
    author: "orcarouter",
    model_size: "35B",
    quant: "Mix-31G",
    vision: false,
    min_vram_gib: 24,
    gated: true,
    default_context: 262_144,
    description: "Gated HF repo (needs HF_TOKEN). Text-only 262K ctx for A100 40 GB.",
  },
  {
    id: "orcarouter-33g",
    label: "Orcarouter Qwen4 35B-A3B Mix-33G",
    display_name: "Qwen4 35B-A3B Abliterated",
    author: "orcarouter",
    model_size: "35B",
    quant: "Mix-33G",
    vision: false,
    min_vram_gib: 26,
    gated: true,
    default_context: 262_144,
    description: "Gated HF repo (needs HF_TOKEN). Higher-precision text-only mix.",
  },
  {
    id: "27b-q5",
    label: "Qwen3.8 27B Q5_K_P",
    display_name: "Qwen3.8 27B Uncensored",
    author: "HauhauCS",
    model_size: "27B",
    quant: "Q5_K_P",
    vision: true,
    min_vram_gib: 21,
    gated: false,
    default_context: 98_304,
    description: "Dense 27B with vision for A100 40 GB / 24 GB+ GPUs.",
  },
  {
    id: "27b-q4",
    label: "Qwen3.8 27B Q4_K_P",
    display_name: "Qwen3.8 27B Uncensored",
    author: "HauhauCS",
    model_size: "27B",
    quant: "Q4_K_P",
    vision: true,
    min_vram_gib: 19,
    gated: false,
    default_context: 65_536,
    description: "Default for L4 24 GB: dense 27B with vision.",
  },
  {
    id: "9b-q6",
    label: "Qwen3.5 9B Q6_K",
    display_name: "Qwen3.5 9B Uncensored",
    author: "HauhauCS",
    model_size: "9B",
    quant: "Q6_K",
    vision: true,
    min_vram_gib: 10,
    gated: false,
    default_context: 32_768,
    description: "Default for Free T4 16 GB: fast 9B with vision.",
  },
];

// Legacy Colab profile keys remain accepted if previously saved or requested directly.
const LEGACY_COLAB_MODELS = [
  {
    id: "qwen4-q6",
    label: "Qwen4 35B-A3B Heretic Q6_K",
    display_name: "Qwen4 35B-A3B Heretic",
    author: "synthetic0x",
    model_size: "35B",
    quant: "Q6_K",
    vision: false,
    min_vram_gib: 34,
    gated: false,
    default_context: 196_608,
    legacy: true,
  },
  {
    id: "qwen4-q5",
    label: "Qwen4 35B-A3B Heretic Q5_K_M",
    display_name: "Qwen4 35B-A3B Heretic",
    author: "synthetic0x",
    model_size: "35B",
    quant: "Q5_K_M",
    vision: false,
    min_vram_gib: 26,
    gated: false,
    default_context: 131_072,
    legacy: true,
  },
  {
    id: "qwen4-q4",
    label: "Qwen4 35B-A3B Heretic Q4_K_M",
    display_name: "Qwen4 35B-A3B Heretic",
    author: "synthetic0x",
    model_size: "35B",
    quant: "Q4_K_M",
    vision: false,
    min_vram_gib: 21,
    gated: false,
    default_context: 196_608,
    legacy: true,
  },
  {
    id: "27b-iq3",
    label: "Qwen3.8 27B IQ3_M",
    display_name: "Qwen3.8 27B Uncensored",
    author: "HauhauCS",
    model_size: "27B",
    quant: "IQ3_M",
    vision: true,
    min_vram_gib: 14,
    gated: false,
    default_context: 32_768,
    legacy: true,
  },
];

const ALL_COLAB_MODELS = new Map([...COLAB_MODELS, ...LEGACY_COLAB_MODELS].map((item) => [item.id, item]));

export function isValidColabProfile(value) {
  return typeof value === "string" && ALL_COLAB_MODELS.has(value);
}

export function getColabModel(id) {
  return typeof id === "string" ? ALL_COLAB_MODELS.get(id) ?? null : null;
}

function validCloudBase(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const localHttp = parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
    if (parsed.protocol !== "https:" && !localHttp) return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    return trimmed;
  } catch {
    return null;
  }
}

function cleanSecret(env, key) {
  const value = env?.[key];
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Cloud OpenAI-compatible API models available to this Worker.
 * Never returns API key values in public descriptors; `provider.apiKey` is internal only.
 */
export function cloudModelsFor(env = {}) {
  const list = [];
  const add = ({ id, label, display_name, author, model_size, quant, baseUrl, apiModel, thinkingModel = null, num_ctx = 262_144, vision = false, required_secret, description }) => {
    const apiKey = cleanSecret(env, required_secret);
    const configured = Boolean(apiKey);
    list.push({
      id,
      label,
      display_name,
      author,
      model_size,
      quant,
      num_ctx,
      vision,
      configured,
      required_secret,
      description,
      provider: {
        id,
        label,
        displayName: display_name,
        author,
        modelSize: model_size,
        quant,
        baseUrl,
        apiKey,
        apiModel,
        thinkingModel,
        numCtx: num_ctx,
        vision,
        requiredSecret: required_secret,
      },
    });
  };

  add({
    id: "cloud:openuncensored-deepseek-v4.1-flash",
    label: "DeepSeek-V4.1-Flash-1214 Uncensored",
    display_name: "DeepSeek-V4.1-Flash-1214 Uncensored",
    author: "OpenUncensored",
    model_size: "763B",
    quant: "Cloud API",
    baseUrl: "https://api.openuncensored.com/v1",
    apiModel: "deepseek-v4.1-flash-1214-uncensored",
    thinkingModel: null,
    num_ctx: 262_144,
    vision: false,
    required_secret: "OPENUNCENSORED_API_KEY",
    description: "763B MoE zero-refusal DeepSeek (4–8% refusals) via OpenUncensored API; no Colab needed.",
  });

  add({
    id: "cloud:openuncensored-qwen4",
    label: "Qwen4 35B-A3B Uncensored (API)",
    display_name: "Qwen4 35B-A3B Uncensored",
    author: "OpenUncensored",
    model_size: "35B",
    quant: "Cloud API",
    baseUrl: "https://api.openuncensored.com/v1",
    apiModel: "qwen4-35b-a3b-uncensored",
    thinkingModel: "qwen4-35b-a3b-uncensored-thinking",
    num_ctx: 262_144,
    vision: false,
    required_secret: "OPENUNCENSORED_API_KEY",
    description: "Instant Qwen4 35B-A3B via OpenUncensored API without waiting for Colab GPU.",
  });

  add({
    id: "cloud:aimlapi-deepseek-v4.1-flash",
    label: "DeepSeek-V4.1-Flash-1214 (AI/ML API)",
    display_name: "DeepSeek-V4.1-Flash-1214 Uncensored",
    author: "AI/ML API",
    model_size: "763B",
    quant: "Cloud API",
    baseUrl: "https://api.aimlapi.com/v1",
    apiModel: "aimlapi/deepseek-v4.1-flash-1214-uncensored",
    thinkingModel: null,
    num_ctx: 262_144,
    vision: false,
    required_secret: "AIMLAPI_API_KEY",
    description: "763B zero-refusal DeepSeek hosted on AI/ML API; no Colab needed.",
  });

  const customBase = validCloudBase(env?.CLOUD_API_BASE);
  const customModel = typeof env?.CLOUD_API_MODEL === "string" ? env.CLOUD_API_MODEL.trim() : "";
  if (customBase && customModel) {
    const customLabel = (typeof env?.CLOUD_API_LABEL === "string" && env.CLOUD_API_LABEL.trim()) || customModel;
    add({
      id: "cloud:custom",
      label: customLabel,
      display_name: customLabel,
      author: "Custom API",
      model_size: "763B",
      quant: "Cloud API",
      baseUrl: customBase,
      apiModel: customModel,
      thinkingModel: null,
      num_ctx: 262_144,
      vision: false,
      required_secret: "CLOUD_API_KEY",
      description: `Custom OpenAI-compatible endpoint (${customModel}).`,
    });
  }

  return list;
}

export function publicCloudModels(env = {}) {
  return cloudModelsFor(env).map(({ provider: _omit, ...pub }) => pub);
}

export function findCloudModel(env, id) {
  if (typeof id !== "string" || !id.startsWith("cloud:")) return null;
  return cloudModelsFor(env).find((item) => item.id === id) ?? null;
}

export async function readModelSelection(db) {
  const row = await readState(db, MODEL_SELECTION_KEY).catch(() => null);
  const rawSelected = row?.selected_model;
  const rawColab = row?.colab_profile;
  const colab_profile = isValidColabProfile(rawColab) ? rawColab : "auto";
  const selected_model = typeof rawSelected === "string" && (rawSelected.startsWith("cloud:") || isValidColabProfile(rawSelected))
    ? rawSelected
    : colab_profile;
  return {
    selected_model,
    colab_profile,
    updated_at: row?.at ?? null,
  };
}

export async function writeModelSelection(db, { selected_model, colab_profile }) {
  const safeColab = isValidColabProfile(colab_profile) ? colab_profile : "auto";
  const safeSelected = typeof selected_model === "string" && (selected_model.startsWith("cloud:") || isValidColabProfile(selected_model))
    ? selected_model
    : safeColab;
  await writeState(db, MODEL_SELECTION_KEY, {
    selected_model: safeSelected,
    colab_profile: safeColab,
  });
  return { selected_model: safeSelected, colab_profile: safeColab };
}

export async function readModelSwitch(db, target = null) {
  const row = await readState(db, MODEL_SWITCH_KEY).catch(() => null);
  if (!row || !SWITCH_STATES.includes(row.state)) return null;
  const age = Date.now() - Date.parse(row.at);
  if (!Number.isFinite(age) || age < -60_000) return null;
  const limit = row.state === "ready" ? SWITCH_READY_MS : SWITCH_STALE_MS;
  if (age > limit) return null;
  if (target && row.target && row.target !== target) return null;
  return {
    profile: row.profile ?? null,
    state: row.state,
    detail: row.detail ?? null,
    percent: Number.isInteger(row.percent) ? row.percent : null,
    at: row.at,
  };
}

export function writeModelSwitch(db, { target, profile, state, detail = null, percent = null }) {
  return writeState(db, MODEL_SWITCH_KEY, {
    target: target ?? null,
    profile: profile ?? null,
    state,
    detail,
    percent: Number.isInteger(percent) ? percent : null,
  });
}

export async function clearModelSwitch(db) {
  await db.prepare("DELETE FROM state WHERE k = ?1").bind(MODEL_SWITCH_KEY).run();
}

/**
 * Resolves the active backend and target object for inference endpoints.
 * When a Cloud API model is selected, returns a synthetic target descriptor with `cloudProvider`
 * (including `apiKey` for server-side calls only; never serialize directly to clients).
 */
export function resolveRuntimeTarget(env, registered, selection) {
  const selectedId = selection?.selected_model || "auto";
  if (typeof selectedId === "string" && selectedId.startsWith("cloud:")) {
    const cloud = findCloudModel(env, selectedId);
    if (!cloud) {
      return {
        backend: "cloud",
        selectedModel: selectedId,
        colabProfile: selection?.colab_profile || "auto",
        cloudModel: null,
        configured: false,
        registered: null,
      };
    }
    return {
      backend: "cloud",
      selectedModel: cloud.id,
      colabProfile: selection?.colab_profile || "auto",
      cloudModel: cloud,
      configured: cloud.configured,
      registered: {
        target: cloud.provider.baseUrl,
        host: "cloud",
        model_name: cloud.display_name,
        model_author: cloud.author,
        model_size: cloud.model_size,
        quant: cloud.quant,
        num_ctx: cloud.num_ctx,
        vision: cloud.vision,
        num_batch: 512,
        control: false,
        cloudProvider: cloud.provider,
      },
    };
  }
  return {
    backend: "colab",
    selectedModel: isValidColabProfile(selectedId) ? selectedId : "auto",
    colabProfile: isValidColabProfile(selection?.colab_profile) ? selection.colab_profile : "auto",
    cloudModel: null,
    configured: true,
    registered: registered ?? null,
  };
}

async function isColabTargetOnline(db, registered) {
  if (!registered?.target) return false;
  if (await freshCheckin(db, registered).catch(() => false)) return true;
  const regAge = Date.now() - Date.parse(registered.at);
  if (Number.isFinite(regAge) && regAge >= 0 && regAge < REGISTER_FRESH_MS) return true;
  const version = await getJson(registered.target, "/api/version", MODEL_PROBE_TIMEOUT_MS);
  return Boolean(version);
}

/** GET /v1/models: catalog + current selection + active Colab GPU / hot-switch status. */
export async function getModels({ env }) {
  const [registered, selection] = await Promise.all([
    readTarget(env.DB).catch(() => null),
    readModelSelection(env.DB),
  ]);
  const online = await isColabTargetOnline(env.DB, registered);
  const liveReg = online ? registered : null;
  const modelSwitch = liveReg ? await readModelSwitch(env.DB, liveReg.target) : null;
  const resolved = resolveRuntimeTarget(env, liveReg, selection);
  return json({
    selected_model: resolved.selectedModel,
    colab_profile: resolved.colabProfile,
    active_backend: resolved.backend,
    active_configured: resolved.configured,
    active_profile_key: liveReg?.profile_key ?? null,
    gpu_name: liveReg?.gpu_name ?? null,
    gpu_vram_gib: typeof liveReg?.gpu_vram_gib === "number" ? liveReg.gpu_vram_gib : null,
    colab_online: online,
    colab_can_switch: Boolean(liveReg?.control),
    model_switch: modelSwitch,
    cloud_models: publicCloudModels(env),
    colab_models: COLAB_MODELS,
  });
}

/** POST /v1/server/model: choose a Cloud API model or Colab GPU profile (hot-switches if online). */
export async function selectModel({ env, request }) {
  const body = await readJsonObject(request, 2048);
  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model) throw badRequest('"model" is required.');

  const busy = await readActiveLock(env.DB);
  if (busy) throw new HttpError(409, "busy", "Wait for the current reply to finish before switching models.", { busy });

  const [registered, current] = await Promise.all([
    readTarget(env.DB),
    readModelSelection(env.DB),
  ]);

  if (model.startsWith("cloud:")) {
    const cloud = findCloudModel(env, model);
    if (!cloud) throw badRequest("Unknown cloud model.");
    if (!cloud.configured) {
      throw new HttpError(409, "unconfigured_model", `Set ${cloud.required_secret} in Worker secrets to use ${cloud.display_name}.`, {
        required_secret: cloud.required_secret,
      });
    }
    const saved = await writeModelSelection(env.DB, {
      selected_model: cloud.id,
      colab_profile: current.colab_profile,
    });
    return json({
      ok: true,
      switching: false,
      active_backend: "cloud",
      ...saved,
    });
  }

  const colabSpec = getColabModel(model);
  if (!colabSpec) throw badRequest("Unknown model.");

  const online = await isColabTargetOnline(env.DB, registered);
  const liveReg = online ? registered : null;

  if (liveReg && model !== "auto" && typeof liveReg.gpu_vram_gib === "number" && liveReg.gpu_vram_gib < colabSpec.min_vram_gib) {
    throw new HttpError(
      409,
      "insufficient_vram",
      `${colabSpec.label} needs at least ${colabSpec.min_vram_gib} GiB VRAM, but the connected GPU has ${liveReg.gpu_vram_gib.toFixed(1)} GiB free.`,
      { required_vram_gib: colabSpec.min_vram_gib, gpu_vram_gib: liveReg.gpu_vram_gib },
    );
  }

  const saved = await writeModelSelection(env.DB, {
    selected_model: model,
    colab_profile: model,
  });

  if (!liveReg || !liveReg.control) {
    await clearModelSwitch(env.DB);
    return json({
      ok: true,
      switching: false,
      active_backend: "colab",
      ...saved,
    });
  }

  if (model !== "auto" && liveReg.profile_key && liveReg.profile_key === model) {
    await clearModelSwitch(env.DB);
    return json({
      ok: true,
      switching: false,
      active_backend: "colab",
      ...saved,
    });
  }

  const label = model === "auto" ? "the best model for this GPU" : colabSpec.label;
  await writeModelSwitch(env.DB, {
    target: liveReg.target,
    profile: model,
    state: "requested",
    detail: `Queued switch to ${label}…`,
    percent: 0,
  });

  return json({
    ok: true,
    switching: true,
    active_backend: "colab",
    ...saved,
  });
}

function cleanDetail(detail) {
  return typeof detail === "string"
    ? detail.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_DETAIL_CHARS) || null
    : null;
}

/** POST /_relay/model-status: Colab reports hot-switch progress, completion, or failure. */
export async function reportModelSwitch(request, env) {
  let fields;
  try {
    fields = await readJsonObject(request, 2048);
  } catch (err) {
    if (err instanceof HttpError) return new Response("bad model-status\n", { status: 400 });
    throw err;
  }
  const { target, profile, state, detail, percent } = fields;
  if (typeof target !== "string" || !validProfileId(profile) && !isValidColabProfile(profile)) {
    return new Response("bad model-status\n", { status: 400 });
  }
  if (!isValidColabProfile(profile)) return new Response("bad profile\n", { status: 400 });
  if (!SWITCH_STATES.includes(state)) return new Response("bad state\n", { status: 400 });
  if (detail != null && typeof detail !== "string") return new Response("bad detail\n", { status: 400 });
  if (percent != null && !(Number.isInteger(percent) && percent >= 0 && percent <= 100)) return new Response("bad percent\n", { status: 400 });
  const current = await readTarget(env.DB);
  if (current && current.target !== target) return Response.json({ ok: true, ignored: true });
  let revertSelection = null;
  if (state === "failed" && current?.target === target && isValidColabProfile(current.profile_key)) {
    const sel = await readModelSelection(env.DB);
    if (sel.selected_model === profile) revertSelection = current.profile_key;
  }
  await Promise.all([
    writeModelSwitch(env.DB, {
      target,
      profile,
      state,
      detail: cleanDetail(detail),
      percent: percent ?? null,
    }),
    revertSelection ? writeModelSelection(env.DB, { selected_model: revertSelection, colab_profile: revertSelection }) : null,
    current?.target === target ? recordIdle(env.DB, target, 0).catch(() => {}) : null,
    current?.target === target ? recordCuCheckin(env.DB, { target }).catch(() => {}) : null,
  ]);
  return Response.json({ ok: true });
}
