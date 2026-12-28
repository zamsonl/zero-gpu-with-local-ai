// POST /v1/chats/:id/continue: resumes the chat's last reply when it stopped early (it hit the
// length cap, the connection dropped, or it was stopped), from the exact point it stopped,
// reasoning included. The added text is streamed like a turn and appended to that same message.

import { requireChat } from "./chats.js";
import { settings } from "./config.js";
import { mappedTranscript, planContext, readCheckpoint, requireContextSpace } from "./context.js";
import { startGeneration } from "./generation.js";
import { HttpError, badRequest, readJsonObject } from "./http.js";
import { GenerationLock } from "./lock.js";
import { readPreferences } from "./preferences.js";
import { continuationPrompt, rawStopTokens, sampling, thinkSplitter } from "./prompt.js";
import { lastMessage, listTranscript } from "./store.js";
import { readTarget, serverInfo } from "./target.js";
import { readModelSelection, resolveRuntimeTarget } from "./models.js";
import { validStyleId, withStylePreferences } from "./styles.js";
import { picturesHaveGpu, readMode } from "./images.js";
import {NDJSON_HEADERS} from './event-stream.js';
import { webNotes } from "./web-tools.js";

const CONTINUABLE = ["length", "stopped", "error"];

export async function continueReply({ env, ctx, params, request }) {
  const config = settings(env);
  const db = env.DB;
  // Optional body `{ think }`: the reasoning effort to carry on with ("medium", "low"; else the default).
  const requestedEffort = await readEffort(request);
  const chat = await requireChat(db, params.id);
  const last = await lastMessage(db, chat.id);
  if (!last || last.role !== "assistant" || !CONTINUABLE.includes(last.status) || !(last.content || last.thinking)) {
    throw badRequest("Only a reply that stopped before it finished can be continued.");
  }
  const effort=requestedEffort??([true,false,'medium','low'].includes(last.stats?.think)?last.stats.think:true);
  const [rawRegistered, selection] = await Promise.all([readTarget(db), readModelSelection(db)]);
  const resolved = resolveRuntimeTarget(env, rawRegistered, selection);
  if (resolved.backend === "cloud" && !resolved.configured) {
    throw new HttpError(409, "unconfigured_model", `Set ${resolved.cloudModel?.required_secret || "the API key"} in Worker secrets to use this Cloud model.`);
  }
  const registered = resolved.registered;
  if (!registered) {
    throw new HttpError(503, "offline", "No model server has registered yet. Start the Colab notebook.");
  }
  if (resolved.backend === "colab" && picturesHaveGpu(await readMode(db, registered))) {
    throw new HttpError(409, "image_mode", "The GPUs are making pictures right now. Switch back to chat first.");
  }

  const acquired = await GenerationLock.acquire(db, chat.id);
  if (acquired.busy) {
    throw new HttpError(409, "busy", "Another reply is being generated right now.", { busy: acquired.busy });
  }
  const { lock } = acquired;

  let job;
  try {
    let preferences = await readPreferences(db, env);
    const style = validStyleId(last.stats?.style) ? last.stats.style : "normal";
    preferences = withStylePreferences(preferences, style);
    const { numCtx, numBatch, modelFamily, inferenceTransport, cloudProvider } = serverInfo(env, registered);
    // Each continued part without thinking: as long as a fresh reply without thinking may be.
    const plain = numCtx >= 49_152 ? 16_384 : 4096;
    if (effort === false) preferences = { ...preferences, max_reply_tokens: Math.min(preferences.max_reply_tokens ?? plain, plain) };
    // A reply that had reasoning carries on with reasoning on (at the asked effort); one written
    // without it, without.
    const think = last.thinking ? effort : false;
    // Finish answer explicitly leaves a too-large reasoning trace out of the model
    // request. The original trace stays on `continued:last` and is never deleted.
    const partial = effort === false ? { ...last, thinking: "" } : last;
    const stop = rawStopTokens(modelFamily);
    const options = { ...sampling(think, numCtx, preferences, numBatch, modelFamily), ...(stop ? { stop } : {}) };
    const earlier = mappedTranscript((await listTranscript(db, chat.id)).filter((m) => m.id !== last.id));
    const lastUser = earlier.findLast((m) => m.role === "user");
    if (!lastUser) throw badRequest("This reply has no question before it to continue from.");
    // A reply that used web tools carries on with what it found (tools are not offered here).
    const notes = webNotes(last.stats?.web);
    // The unfinished reply always goes in whole (with those notes); the earlier conversation gets
    // what room is left.
    const plannedPartial = notes ? { ...partial, thinking: (partial.thinking ?? "") + " ".repeat(notes.length + 24) } : partial;
    const plan = planContext({ transcript: earlier, numCtx, think, preferences, partial: plannedPartial, checkpoint: await readCheckpoint(db, chat.id), modelFamily });
    const forceRecovery=!!last.thinking&&(effort===false||plan.context.over_budget||!!last.stats?.recovery);
    if(!forceRecovery)requireContextSpace(plan);
    const messages = notes ? [...plan.messages, { role: "user", content: notes }] : plan.messages;
    job = {
      db,
      env,
      registered,
      preferences,
      style,
      plannedThink: think,
      forceRecovery,
      recoveryAnswerOnly: effort===false,
      autoCompact: plan.context.would_omit_history||plan.context.estimated_input_tokens>=plan.context.input_budget_tokens*0.9,
      lock,
      chat,
      userMessage: lastUser,
      continued: last,
      target: registered.target,
      cloudProvider,
      inferenceTransport,
      path: "/api/generate",
      transform: thinkSplitter({ thinking: think && !last.content, modelFamily }),
      body: {
        model: config.model,
        prompt: continuationPrompt({ system: preferences.system_prompt, messages, partial, think, modelFamily }),
        raw: true,
        think: modelFamily === "muse-glimmer" && think === false ? "low" : think,
        stream: true,
        truncate: false,
        shift: false,
        keep_alive: -1,
        options,
      },
      timingScale: config.timingScale,
      requestContext: plan.context,
      signal: request.signal,
      continuationNotes: notes,
    };
  } catch (err) {
    await lock.release();
    throw err;
  }
  return new Response(startGeneration(ctx, job), { headers: NDJSON_HEADERS });
}

async function readEffort(request) {
  if (!request.body) return null;
  // Count actual UTF-8 bytes while reading: Content-Length is optional and can
  // understate a streamed body. Empty bodies preserve the saved-effort default.
  const body = await readJsonObject(request, 1024, { allowEmpty: true });
  const think = body?.think;
  if (think == null) return null;
  if (think === true) return true;
  if (think === false) return false;
  if (think === "medium" || think === "low") return think;
  throw badRequest('"think" must be true, false, "medium" or "low".');
}
