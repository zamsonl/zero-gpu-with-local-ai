// POST /v1/chats/:id/turn: checks, takes the generation lock, saves the user message, then hands
// off to the streaming generation. Anything that fails before the hand-off is a plain JSON error.

import { isImage, parseAttachments } from "./attachments.js";
import { requireChat } from "./chats.js";
import { settings } from "./config.js";
import { WEB_RESERVE_CHARS, mappedTranscript, planContext, readCheckpoint, requireContextSpace } from "./context.js";
import { startGeneration } from "./generation.js";
import { HttpError, badRequest, readJsonObject } from "./http.js";
import { GenerationLock } from "./lock.js";
import { readPreferences } from "./preferences.js";
import { chatRequestBody } from "./prompt.js";
import { listTranscript, saveUserMessage } from "./store.js";
import { readTarget, serverInfo } from "./target.js";
import { readModelSelection, resolveRuntimeTarget } from "./models.js";
import { validStyleId, withStylePreferences } from "./styles.js";
import { picturesHaveGpu, readMode } from "./images.js";
import { nowIso } from "./util.js";
import { AUTO_TITLE_CHARS, expectContent, normalizeTitle } from "./validate.js";
import {NDJSON_HEADERS} from './event-stream.js';

// Room for 250K characters of text plus 350K of attached files, even in 3-byte UTF-8, plus pictures.
const TURN_BODY_LIMIT = 3 * 1024 * 1024;

const THINK_EFFORTS = ["medium", "low"];

export async function turn({ env, ctx, request, params }) {
  const config = settings(env);
  const db = env.DB;
  const input = parseTurn(await readJsonObject(request, TURN_BODY_LIMIT));
  const chat = await requireChat(db, params.id);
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
  // The active backend (Colab server or Cloud API model) decides context size and vision support.
  const { numCtx, vision, numBatch, modelFamily, inferenceTransport, cloudProvider } = serverInfo(env, registered);
  if (!vision && input.attachments.some(isImage)) {
    throw new HttpError(409, "no_vision", resolved.backend === "cloud"
      ? "The selected Cloud API model does not support images. Switch to a vision-capable model."
      : "The model server running now can't see pictures. Restart the Colab notebook with vision enabled.");
  }

  const acquired = await GenerationLock.acquire(db, chat.id);
  if (acquired.busy) {
    throw new HttpError(409, "busy", "Another reply is being generated right now.", { busy: acquired.busy });
  }
  const { lock } = acquired;

  let job;
  try {
    const kept = keepBefore(await listTranscript(db, chat.id), input.replaceFrom);
    const preferences = withStylePreferences(await readPreferences(db, env), input.style);
    const plan = planContext({
      transcript: mappedTranscript([...kept, { role: "user", content: input.content, attachments: input.attachments }], vision),
      numCtx, think: input.think, preferences, checkpoint: await readCheckpoint(db, chat.id), modelFamily,
      // Web results need room in the context too; history leaves some free for them.
      toolReserveChars: input.web ? WEB_RESERVE_CHARS : 0,
    });
    requireContextSpace(plan);
    const saved = await saveUserMessage(db, {
      chatId: chat.id,
      replaceFrom: input.replaceFrom,
      content: input.content,
      attachments: input.attachments,
      bucket: env.IMAGES,
      autoTitle: normalizeTitle(titleSource(kept, input), AUTO_TITLE_CHARS),
      now: nowIso(),
    });
    // Pictures from earlier in the chat go too while the server can see them; otherwise only their
    // names (in the text) do.
    const messages = plan.messages;
    job = {
      db,
      env,
      registered,
      preferences,
      style: input.style,
      plannedThink: input.think,
      autoCompact: plan.context.would_omit_history||plan.context.estimated_input_tokens>=plan.context.input_budget_tokens*0.9,
      lock,
      chat: saved.chat,
      userMessage: saved.message,
      target: registered.target,
      cloudProvider,
      inferenceTransport,
      body: chatRequestBody({ model: config.model, numCtx, numBatch, modelFamily, messages, think: input.think, preferences }),
      requestContext: plan.context,
      timingScale: config.timingScale,
      signal: request.signal,
      web: input.web,
      // Pages of the relay itself are never read by the web tools.
      selfOrigin: new URL(request.url).origin,
    };
  } catch (err) {
    await lock.release();
    throw err;
  }
  // From here on the generation owns the lock and releases it when it ends.
  return new Response(startGeneration(ctx, job), { headers: NDJSON_HEADERS });
}

function parseTurn(body) {
  const attachments = parseAttachments(body.attachments);
  // A message may be just files, with no text.
  const content = expectContent(body.content ?? "", "content", { allowEmpty: attachments.length > 0 });
  // true (the model's default effort, xhigh), false, or a lighter effort the template knows.
  if (body.think != null && typeof body.think !== "boolean" && !THINK_EFFORTS.includes(body.think)) {
    throw badRequest('"think" must be true, false, "medium" or "low".');
  }
  // Web search and page reading: on unless the client turns it off.
  if (body.web != null && typeof body.web !== "boolean") throw badRequest('"web" must be true or false.');
  if (body.style != null && !validStyleId(body.style)) throw badRequest('Invalid "style" value.');
  const replaceFrom = body.replace_from ?? null;
  if (replaceFrom !== null && !(Number.isSafeInteger(replaceFrom) && replaceFrom > 0)) {
    throw badRequest('"replace_from" must be a message id.');
  }
  return { content, attachments, think: body.think ?? true, web: body.web ?? true, style: body.style ?? "normal", replaceFrom };
}

/** Strips leading Markdown headings/blockquotes/code fences so auto-titles stay readable. */
export function cleanAutoTitleSource(raw) {
  const text = String(raw ?? "").trim();
  const cleaned = text.replace(/^```[a-z0-9_+.-]*\s*/i, "").replace(/^(?:#{1,6}|>)\s+/, "").trim();
  return cleaned || text;
}

/** What an untitled chat is named after: its first message, or the first file's name. */
function titleSource(kept, input) {
  const first = kept.find((m) => m.role === "user") ?? input;
  const raw = first.content.trim() || first.attachments?.[0]?.name || "Files";
  return cleanAutoTitleSource(raw);
}

/** The transcript with `replaceFrom` (a user message of this chat) and everything after it removed. */
function keepBefore(transcript, replaceFrom) {
  if (replaceFrom === null) return transcript;
  const index = transcript.findIndex((m) => m.id === replaceFrom);
  if (index < 0 || transcript[index].role !== "user") {
    throw badRequest('"replace_from" must be the id of a user message in this chat.');
  }
  return transcript.slice(0, index);
}
