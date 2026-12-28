// What the turn endpoint sends to Ollama: the trimmed conversation and the sampling options.

import { IMAGE_CHARS } from "./attachments.js";

/**
 * Picks the conversation context from `transcript` (oldest first, `{role, content, images?}`):
 * newest first until adding the next message would exceed `maxChars` (a picture counts as
 * IMAGE_CHARS). The newest user message is always kept, assistant messages with empty content are
 * skipped, thinking is never included, and the result starts at a user message.
 */
export function buildContext(transcript, maxChars) {
  const newestUser = transcript.findLastIndex((m) => m.role === "user");
  const picked = [];
  let total = 0;
  for (let i = transcript.length - 1; i >= 0; i--) {
    const { role, content, images } = transcript[i];
    if (role === "assistant" && !content) continue;
    const size = content.length + (images?.length ?? 0) * IMAGE_CHARS;
    if (i !== newestUser && total + size > maxChars) break;
    picked.push(images?.length ? { role, content, images } : { role, content });
    total += size;
  }
  picked.reverse();
  while (picked.length > 1 && picked[0].role === "assistant") picked.shift();
  return picked;
}

/**
 * Characters of conversation to send: what fits in `numCtx` after reserving room for the reply
 * (at roughly 3 characters per token), or the user's chosen amount if that is smaller.
 */
export function historyBudget(chosen, numCtx, replyTokens) {
  const fits = Math.max(4_000, (numCtx - replyTokens - 1_024) * 3);
  return chosen == null ? fits : Math.min(chosen, fits);
}

/**
 * Qwen's recommended sampling for each mode, with the user's overrides (null keeps the default).
 * Thinking replies get a bigger budget on a server with a big context (L4/A100), where long
 * reasoning would otherwise be cut off before the answer.
 */
export function rawStopTokens(modelFamily = "qwen35") {
  return modelFamily === "muse-glimmer" ? ["<|eot|>", "<|end_of_text|>"] : null;
}

function escapeGlimmer(text) {
  return String(text ?? "").replaceAll("<|", "< |").replaceAll("<image>", "< image>").replaceAll("<video>", "< video>");
}

function glimmerStrength(think) {
  if (think === false || think === "low") return "8";
  if (think === "medium") return "32";
  return "512";
}

export function sampling(think, numCtx, { temperature = null, max_reply_tokens = null } = {}, numBatch = 512, modelFamily = "qwen35") {
  // Long code was cut every 4,096 tokens without thinking (and thinking ate most of 24,576), so a
  // big-context server allows replies of a few thousand lines; a longer one still continues by itself.
  const big = numCtx >= 49_152;
  const thinkBudget = big ? 32_768 : 10_240;
  const options = modelFamily === "muse-glimmer"
    ? { num_ctx: numCtx, temperature: 1.0, top_p: 0.95, top_k: 64, num_predict: think ? thinkBudget : (big ? 16_384 : 4096) }
    : think
      ? { num_ctx: numCtx, temperature: 1.0, top_p: 0.95, top_k: 20, num_predict: thinkBudget }
      : { num_ctx: numCtx, temperature: 0.7, top_p: 0.8, top_k: 20, presence_penalty: 1.5, num_predict: big ? 16_384 : 4096 };
  if (temperature !== null) options.temperature = temperature;
  if (max_reply_tokens !== null) options.num_predict = max_reply_tokens;
  if (numBatch !== 512) options.num_batch = numBatch;
  return options;
}

// ---------------------------------------------------------------- continuing a cut-off reply
//
// A reply that stopped early (length cap, dropped connection, Stop) is resumed by sending the model
// its own conversation in the model's chat format, ending with the unfinished reply, through
// /api/generate in raw mode: the model carries on from the exact point it stopped, reasoning
// included. The format below mirrors the model's template (ChatML, reasoning inside <think>).

/** What the template adds to the system message when thinking is on (its default effort). */
export const REASONING_XHIGH =
  "Reasoning effort is set to xhigh. Please think carefully through the task, validate key assumptions, consider plausible alternatives, and prioritize correctness, consistency, and clarity in the final answer.";
export const REASONING_LOW =
  "Reasoning effort is set to low. Keep your thinking brief and focused, moving directly to the conclusion without unnecessary elaboration.";

/**
 * The template's reasoning instructions for `think`: true (its default effort, xhigh), "medium" (it
 * adds nothing), "low", or false (no reasoning).
 */
export function reasoningInstructions(think) {
  if (think === true) return REASONING_XHIGH;
  if (think === "low") return REASONING_LOW;
  return "";
}

/**
 * The raw prompt for continuing `partial` (`{thinking, content}`) after `messages` (oldest first,
 * `{role, content}`, user first), with custom instructions `system` and thinking `think`.
 */
export function continuationPrompt({ system = "", messages, partial, think, modelFamily = "qwen35" }) {
  if (modelFamily === "muse-glimmer") {
    const today = new Date().toISOString().slice(0, 10);
    const instructions = system.trim();
    const strength = glimmerStrength(think);
    const parts = [
      `<|begin_of_text|><|start|>system<|message|>You are an open source large language model trained by Meta Superintelligence Labs\n\nKnowledge cutoff: 2026-02-28.\n\nCurrent date: ${today}.${instructions ? "\n\n" + escapeGlimmer(instructions) : ""}\n\nReasoning strength: ${strength}.\n\nUse the appropriate recipient for each message:\n\n- "self": private reasoning and tool planning.\n- "commentary": user-visible intermediate updates while the assistant will continue working, including messages sent to the user before or between tool calls.\n- "user": messages that end the assistant turn, such as a completed response or clarification question that waits for the user's reply; do not use for pre-tool updates or partial responses.\n\n# Valid recipients: "self", "commentary", "user".<|eot|>`,
    ];
    for (const { role, content } of messages) {
      parts.push(
        role === "user"
          ? `<|start|>user<|message|>${escapeGlimmer(content.trim())}<|eot|>`
          : `<|start|>assistant to=user<|message|>${escapeGlimmer(content.trim())}<|eot|>`,
      );
    }
    const thinking = partial.thinking ?? "";
    const content = partial.content ?? "";
    if (content || !think) {
      if (thinking.trim()) {
        parts.push(`<|start|>assistant to=self<|message|>${escapeGlimmer(thinking.trim())}<|eom|><|start|>assistant to=user<|message|>${escapeGlimmer(content)}`);
      } else {
        parts.push(`<|start|>assistant to=user<|message|>${escapeGlimmer(content)}`);
      }
    } else {
      parts.push(`<|start|>assistant to=self<|message|>${escapeGlimmer(thinking)}`);
    }
    return parts.join("");
  }
  const parts = [];
  const instructions = [reasoningInstructions(think), system.trim()].filter(Boolean).join("\n\n");
  if (instructions) parts.push(`<|im_start|>system\n${instructions}<|im_end|>\n`);
  for (const { role, content } of messages) {
    parts.push(
      role === "user"
        ? `<|im_start|>user\n${content.trim()}<|im_end|>\n`
        : `<|im_start|>assistant\n<think>\n\n</think>\n\n${content.trim()}<|im_end|>\n`,
    );
  }
  const thinking = partial.thinking ?? "";
  const content = partial.content ?? "";
  // Still reasoning: reopen <think> with what it had; already answering: close it and resume there.
  parts.push(
    content || !think
      ? `<|im_start|>assistant\n<think>\n${thinking.trim()}\n</think>\n\n${content}`
      : `<|im_start|>assistant\n<think>\n${thinking}`,
  );
  return parts.join("");
}

/**
 * Turns raw /api/generate chunks into /api/chat-shaped ones, splitting reasoning from the answer
 * at "</think>" (Qwen) or "<|eom|><|start|>assistant to=...<|message|>" (Muse Glimmer 1.5).
 */
export function thinkSplitter({ thinking, modelFamily = "qwen35" }) {
  if (modelFamily === "muse-glimmer") return glimmerThinkSplitter({ thinking });
  const CLOSE = "</think>";
  let inThinking = thinking;
  let held = ""; // the tail that might be the start of "</think>"
  let answerStarted = false;

  const answer = (text) => {
    if (answerStarted) return text;
    const trimmed = text.replace(/^\n+/, "");
    if (trimmed) answerStarted = true;
    return trimmed;
  };

  return (chunk) => {
    let text = held + (chunk.response ?? "");
    held = "";
    let thought = chunk.thinking ?? "";
    let said = "";
    if (inThinking) {
      const close = text.indexOf(CLOSE);
      if (close >= 0) {
        thought += text.slice(0, close);
        said = answer(text.slice(close + CLOSE.length));
        inThinking = false;
      } else if (chunk.done) {
        thought += text;
      } else {
        // Hold back a possible partial "</think>" until the next chunk shows what it is.
        let keep = 0;
        for (let n = Math.min(CLOSE.length - 1, text.length); n > 0; n--) {
          if (CLOSE.startsWith(text.slice(-n))) {
            keep = n;
            break;
          }
        }
        thought += text.slice(0, text.length - keep);
        held = text.slice(text.length - keep);
      }
    } else {
      said = answer(text);
    }
    const { response, thinking: _ignored, ...rest } = chunk;
    return { ...rest, message: { role: "assistant", thinking: thought, content: said } };
  };
}

function glimmerThinkSplitter({ thinking }) {
  const EOM = "<|eom|>";
  const MSG = "<|message|>";
  const EOT = "<|eot|>";
  const END = "<|end_of_text|>";
  const STOP_TAGS = [EOM, EOT, END];
  let mode = thinking ? "thinking" : "content";
  let headerBuf = "";
  let held = "";
  let ended = false;
  let answerStarted = false;

  const answer = (text) => {
    if (answerStarted) return text;
    const trimmed = text.replace(/^\n+/, "");
    if (trimmed) answerStarted = true;
    return trimmed;
  };

  const firstTag = (text, tags) => {
    let bestIdx = -1;
    let bestTag = null;
    for (const tag of tags) {
      const idx = text.indexOf(tag);
      if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) {
        bestIdx = idx;
        bestTag = tag;
      }
    }
    return bestIdx >= 0 ? { idx: bestIdx, tag: bestTag } : null;
  };

  const partialSuffix = (text, tags) => {
    let keep = 0;
    for (const tag of tags) {
      for (let n = Math.min(tag.length - 1, text.length); n > keep; n--) {
        if (tag.startsWith(text.slice(-n))) {
          keep = n;
          break;
        }
      }
    }
    return keep;
  };

  return (chunk) => {
    let text = held + (chunk.response ?? "");
    held = "";
    let thought = chunk.thinking ?? "";
    let said = "";

    while (text && !ended) {
      if (mode === "header") {
        const combined = headerBuf + text;
        const idx = combined.indexOf(MSG);
        const endHit = firstTag(combined, [EOT, END]);
        if (endHit && (idx < 0 || endHit.idx < idx)) {
          headerBuf = "";
          ended = true;
          text = "";
          break;
        }
        if (idx < 0) {
          headerBuf = combined;
          text = "";
          break;
        }
        const header = combined.slice(0, idx);
        headerBuf = "";
        text = combined.slice(idx + MSG.length);
        mode = header.includes("to=self") ? "thinking" : "content";
        continue;
      }
      const hit = firstTag(text, STOP_TAGS);
      if (hit) {
        const prefix = text.slice(0, hit.idx);
        if (mode === "thinking") thought += prefix;
        else said += answer(prefix);
        if (hit.tag === EOM) {
          text = text.slice(hit.idx + EOM.length);
          mode = "header";
          headerBuf = "";
          continue;
        }
        ended = true;
        text = "";
        break;
      }
      if (chunk.done) {
        if (mode === "thinking") thought += text;
        else said += answer(text);
        text = "";
        break;
      }
      const keep = partialSuffix(text, STOP_TAGS);
      const emit = text.slice(0, text.length - keep);
      if (mode === "thinking") thought += emit;
      else said += answer(emit);
      held = text.slice(text.length - keep);
      text = "";
    }

    const { response, thinking: _ignored, ...rest } = chunk;
    return { ...rest, message: { role: "assistant", thinking: thought, content: said } };
  };
}

/** `preferences` (see preferences.js) adds custom instructions as a system message and overrides. */
export function chatRequestBody({ model, numCtx, messages, think, preferences = {}, numBatch = 512, modelFamily = "qwen35" }) {
  const system = preferences.system_prompt?.trim();
  const wireThink = modelFamily === "muse-glimmer" && think === false ? "low" : think;
  return {
    model,
    messages: system ? [{ role: "system", content: system }, ...messages] : messages,
    stream: true,
    truncate: false,
    shift: false,
    think: wireThink,
    keep_alive: -1,
    options: sampling(think, numCtx, preferences, numBatch, modelFamily),
  };
}
