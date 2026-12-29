// Translates Ollama /api/chat and /api/generate requests to OpenAI-compatible
// /chat/completions SSE streams and yields Ollama-shaped NDJSON chunks.

import { IdleTimeout, UpstreamError } from "./ollama.js";

function imageMime(base64) {
  if (typeof base64 !== "string") return "image/jpeg";
  if (base64.startsWith("iVBOR")) return "image/png";
  if (base64.startsWith("UklGR")) return "image/webp";
  if (base64.startsWith("R0lGO")) return "image/gif";
  return "image/jpeg";
}

function stripThinkBlock(text) {
  const s = String(text ?? "");
  const closed = s.match(/^<think>[\s\S]*?<\/think>\s*/);
  if (closed) return s.slice(closed[0].length);
  return s;
}

/** Parses Qwen ChatML raw prompts emitted by `continuationPrompt()` into OpenAI messages. */
export function parseChatMlPrompt(prompt) {
  const text = String(prompt ?? "");
  const messages = [];
  const re = /<\|im_start\|>(system|user|assistant)\n([\s\S]*?)<\|im_end\|>\s*/g;
  let lastEnd = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    const role = match[1];
    let content = match[2];
    if (role === "assistant") content = stripThinkBlock(content);
    messages.push({ role, content: content.trim() });
    lastEnd = re.lastIndex;
  }
  const tail = text.slice(lastEnd);
  const open = tail.match(/<\|im_start\|>(system|user|assistant)\n([\s\S]*)$/);
  if (open) {
    const role = open[1];
    let content = open[2];
    if (role === "assistant") {
      if (/^<think>[\s\S]*?<\/think>\s*/.test(content)) {
        content = stripThinkBlock(content);
      } else if (content.startsWith("<think>")) {
        content = content.slice("<think>".length).trim();
        if (content) {
          messages.push({ role: "assistant", content });
          messages.push({ role: "user", content: "Continue directly from the unfinished draft above and finish the final answer." });
        }
        return messages;
      }
      if (content.trim()) {
        messages.push({ role: "assistant", content: content.trim() });
        messages.push({ role: "user", content: "Continue directly from the exact end of your unfinished reply above without repeating any text already written." });
      }
      return messages;
    }
    if (content.trim()) messages.push({ role, content });
  }
  if (!messages.length && text.trim()) messages.push({ role: "user", content: text.trim() });
  return messages;
}

function convertMessages(rawMessages, allowVision = false) {
  const out = [];
  const pendingToolIds = [];
  let nextCall = 1;

  for (const msg of rawMessages ?? []) {
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      const tool_calls = msg.tool_calls.map((call) => {
        const id = typeof call?.id === "string" && call.id ? call.id : `call_${nextCall++}`;
        pendingToolIds.push(id);
        const fn = call?.function ?? {};
        const rawArgs = fn.arguments;
        return {
          id,
          type: "function",
          function: {
            name: String(fn.name ?? ""),
            arguments: typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs ?? {}),
          },
        };
      });
      out.push({
        role: "assistant",
        content: msg.content ? String(msg.content) : null,
        tool_calls,
      });
      continue;
    }
    if (msg.role === "tool") {
      const tool_call_id = pendingToolIds.shift() || `call_${nextCall++}`;
      out.push({
        role: "tool",
        tool_call_id,
        content: String(msg.content ?? ""),
      });
      continue;
    }
    if (allowVision && Array.isArray(msg.images) && msg.images.length) {
      const parts = [{ type: "text", text: String(msg.content ?? "") }];
      for (const img of msg.images) {
        parts.push({
          type: "image_url",
          image_url: { url: `data:${imageMime(img)};base64,${img}` },
        });
      }
      out.push({ role: msg.role || "user", content: parts });
      continue;
    }
    out.push({ role: msg.role || "user", content: String(msg.content ?? "") });
  }
  return out;
}

/** Converts an Ollama `/api/chat` or `/api/generate` body into an OpenAI `/chat/completions` payload. */
export function toOpenAiRequest(body, path, cloudProvider) {
  const think = body?.think;
  const wantsThink = Boolean(think);
  const model = wantsThink && cloudProvider?.thinkingModel
    ? cloudProvider.thinkingModel
    : cloudProvider?.apiModel;
  const rawMessages = path === "/api/generate" && typeof body?.prompt === "string"
    ? parseChatMlPrompt(body.prompt)
    : body?.messages ?? [];

  const payload = {
    model,
    messages: convertMessages(rawMessages, Boolean(cloudProvider?.vision)),
    stream: true,
    stream_options: { include_usage: true },
  };

  if (think === true) payload.reasoning_effort = "high";
  else if (think === "medium" || think === "low") payload.reasoning_effort = think;

  if (Array.isArray(body?.tools) && body.tools.length) {
    payload.tools = body.tools;
  }

  if (body?.format && typeof body.format === "object") {
    payload.response_format = { type: "json_object" };
  }

  const opts = body?.options ?? {};
  if (Number.isInteger(opts.num_predict) && opts.num_predict > 0) payload.max_tokens = opts.num_predict;
  if (typeof opts.temperature === "number" && Number.isFinite(opts.temperature)) payload.temperature = opts.temperature;
  if (typeof opts.top_p === "number" && Number.isFinite(opts.top_p)) payload.top_p = opts.top_p;

  return payload;
}

/** Splits inline `<think>...</think>` blocks that some OpenAI-compatible APIs emit inside `delta.content`. */
function createInlineThinkSplitter() {
  const OPEN = "<think>";
  const CLOSE = "</think>";
  let mode = "content"; // "content" | "thinking"
  let buf = "";

  function partialMatchSuffix(text, tag) {
    for (let n = Math.min(tag.length - 1, text.length); n > 0; n--) {
      if (tag.startsWith(text.slice(-n))) return n;
    }
    return 0;
  }

  return {
    push(chunkText) {
      if (!chunkText) return { thinking: "", content: "" };
      buf += chunkText;
      let thinking = "";
      let content = "";
      while (buf) {
        if (mode === "content") {
          const idx = buf.indexOf(OPEN);
          if (idx >= 0) {
            content += buf.slice(0, idx);
            buf = buf.slice(idx + OPEN.length);
            mode = "thinking";
            continue;
          }
          const keep = partialMatchSuffix(buf, OPEN);
          content += buf.slice(0, buf.length - keep);
          buf = buf.slice(buf.length - keep);
          break;
        }
        const idx = buf.indexOf(CLOSE);
        if (idx >= 0) {
          thinking += buf.slice(0, idx);
          buf = buf.slice(idx + CLOSE.length).replace(/^\n+/, "");
          mode = "content";
          continue;
        }
        const keep = partialMatchSuffix(buf, CLOSE);
        thinking += buf.slice(0, buf.length - keep);
        buf = buf.slice(buf.length - keep);
        break;
      }
      return { thinking, content };
    },
    flush() {
      const rest = buf;
      buf = "";
      if (!rest) return { thinking: "", content: "" };
      return mode === "thinking" ? { thinking: rest, content: "" } : { thinking: "", content: rest };
    },
  };
}

function withIdleTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new IdleTimeout()), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function* readSse(body, { signal, idleMs }) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const cancel = () => reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  let buffer = "";
  let dataLines = [];
  try {
    for (;;) {
      const { done, value } = await withIdleTimeout(reader.read(), idleMs);
      signal.throwIfAborted();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (!line) {
          if (dataLines.length) {
            yield dataLines.join("\n");
            dataLines = [];
          }
          continue;
        }
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    const tail = (buffer + decoder.decode()).replace(/\r$/, "");
    if (tail.startsWith("data:")) dataLines.push(tail.slice(5).trimStart());
    if (dataLines.length) yield dataLines.join("\n");
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

function redactKey(text, apiKey) {
  let out = String(text ?? "");
  if (apiKey) out = out.replaceAll(apiKey, "[redacted]");
  return out.slice(0, 300);
}

function finalizeToolCalls(byIndex) {
  const entries = [...byIndex.entries()].sort((a, b) => a[0] - b[0]);
  return entries.map(([, call]) => {
    let args = {};
    if (call.arguments && call.arguments.trim()) {
      try {
        args = JSON.parse(call.arguments);
      } catch {
        args = {};
      }
    }
    return {
      ...(call.id ? { id: call.id } : {}),
      function: {
        name: call.name,
        arguments: args,
      },
    };
  });
}

function mapFinishReason(reason) {
  if (reason === "length" || reason === "max_tokens") return "length";
  return "stop";
}

/** Streams a reply from an OpenAI-compatible Cloud API in Ollama `/api/chat` chunk shape. */
export async function* streamCloudChat({
  cloudProvider,
  body,
  path = "/api/chat",
  signal,
  timing,
  status,
  requestBudget = null,
  fetchImpl = fetch,
}) {
  if (!cloudProvider?.baseUrl || !cloudProvider?.apiKey || !cloudProvider?.apiModel) {
    throw new UpstreamError(
      `Cloud model is not configured. Set ${cloudProvider?.requiredSecret || "its API key"} in Worker secrets.`,
      { code: "unconfigured_model" },
    );
  }
  const url = `${cloudProvider.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const payload = toOpenAiRequest(body, path, cloudProvider);
  const startedAt = Date.now();
  let firstTokenAt = null;
  let usage = null;
  let finishReason = null;
  let sawDone = false;
  let emittedFirst = false;
  const toolCalls = new Map();
  const splitter = createInlineThinkSplitter();

  status?.set("connecting", `Connecting to ${cloudProvider.author || "Cloud API"}`, 1);

  const sendRequest = async (reqPayload) => {
    if (requestBudget) {
      if (requestBudget.used >= requestBudget.limit) {
        throw new UpstreamError("This reply reached its request budget.", { code: "request_limit" });
      }
      requestBudget.used++;
    }
    return fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        authorization: `Bearer ${cloudProvider.apiKey}`,
      },
      body: JSON.stringify(reqPayload),
      signal,
    });
  };

  let response;
  try {
    response = await sendRequest(payload);
    if (response.status === 400 && payload.stream_options) {
      const errBody = await response.text().catch(() => "");
      if (/stream_options/i.test(errBody)) {
        const { stream_options: _omit, ...fallbackPayload } = payload;
        response = await sendRequest(fallbackPayload);
      } else {
        throw new UpstreamError(`Cloud API answered HTTP 400: ${redactKey(errBody, cloudProvider.apiKey)}`);
      }
    }
  } catch (err) {
    if (signal?.aborted) throw signal.reason;
    if (err instanceof UpstreamError) throw err;
    throw new UpstreamError(`Cloud API could not be reached: ${redactKey(err?.message || err, cloudProvider.apiKey)}`);
  }

  if (!response.ok) {
    const rawText = await response.text().catch(() => "");
    let message = rawText;
    try {
      const parsed = JSON.parse(rawText);
      message = parsed?.error?.message || parsed?.error || rawText;
    } catch { /* plain text */ }
    throw new UpstreamError(
      `Cloud API answered HTTP ${response.status}: ${redactKey(message || response.statusText, cloudProvider.apiKey)}`,
    );
  }

  try {
    for await (const data of readSse(response.body, { signal, idleMs: timing?.idleMs ?? 120_000 })) {
      if (data === "[DONE]") { sawDone = true; break; }
      let event;
      try {
        event = JSON.parse(data);
      } catch {
        continue;
      }
      if (event.error) {
        const msg = event.error?.message || (typeof event.error === "string" ? event.error : JSON.stringify(event.error));
        throw new UpstreamError(`Cloud API error: ${redactKey(msg, cloudProvider.apiKey)}`);
      }
      if (event.usage && typeof event.usage === "object") usage = event.usage;
      const choice = Array.isArray(event.choices) ? event.choices[0] : null;
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta ?? {};

      let thinking = typeof delta.reasoning_content === "string"
        ? delta.reasoning_content
        : typeof delta.reasoning === "string"
          ? delta.reasoning
          : "";
      let content = "";
      if (typeof delta.content === "string" && delta.content) {
        const split = splitter.push(delta.content);
        thinking += split.thinking;
        content += split.content;
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = Number.isInteger(tc?.index) ? tc.index : 0;
          const cur = toolCalls.get(idx) ?? { id: "", name: "", arguments: "" };
          if (typeof tc?.id === "string" && tc.id) cur.id = tc.id;
          if (typeof tc?.function?.name === "string") cur.name += tc.function.name;
          if (typeof tc?.function?.arguments === "string") cur.arguments += tc.function.arguments;
          toolCalls.set(idx, cur);
        }
      }

      if (thinking || content) {
        if (!emittedFirst) {
          emittedFirst = true;
          firstTokenAt = Date.now();
          status?.stop();
        }
        yield {
          done: false,
          message: { role: "assistant", thinking, content },
        };
      }
    }
  } catch (err) {
    if (signal?.aborted) throw signal.reason;
    if (err instanceof UpstreamError) throw err;
    throw new UpstreamError(
      err instanceof IdleTimeout ? "Cloud API stopped responding mid-reply." : "The connection to the Cloud API dropped mid-reply.",
      { code: "upstream_connection", cause: err },
    );
  }

  const tail = splitter.flush();
  if (tail.thinking || tail.content) {
    if (!emittedFirst) {
      emittedFirst = true;
      firstTokenAt = Date.now();
      status?.stop();
    }
    yield {
      done: false,
      message: { role: "assistant", thinking: tail.thinking, content: tail.content },
    };
  }

  if (!sawDone && !finishReason) {
    status?.stop();
    throw new UpstreamError("The connection to the Cloud API dropped mid-reply.", { code: "upstream_connection" });
  }

  status?.stop();
  const endedAt = Date.now();
  const totalNs = Math.max(0, endedAt - startedAt) * 1e6;
  const evalNs = firstTokenAt != null ? Math.max(1, endedAt - firstTokenAt) * 1e6 : totalNs;
  const calls = finalizeToolCalls(toolCalls);
  const doneChunk = {
    done: true,
    done_reason: mapFinishReason(finishReason),
    message: {
      role: "assistant",
      thinking: "",
      content: "",
      ...(calls.length ? { tool_calls: calls } : {}),
    },
    ...(Number.isFinite(usage?.prompt_tokens) ? { prompt_eval_count: usage.prompt_tokens } : {}),
    ...(Number.isFinite(usage?.completion_tokens) ? { eval_count: usage.completion_tokens } : {}),
    total_duration: totalNs,
    eval_duration: evalNs,
  };
  yield doneChunk;
}
