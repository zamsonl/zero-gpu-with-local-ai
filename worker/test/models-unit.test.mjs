// Standalone unit tests for model catalog, Cloud API resolution, OpenAI request translation,
// and SSE streaming (runs with zero dependencies: node --test test/models-unit.test.mjs).

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { COLAB_MODELS, cloudModelsFor, publicCloudModels, resolveRuntimeTarget } from "../src/models.js";
import { parseChatMlPrompt, streamCloudChat, toOpenAiRequest } from "../src/cloud-stream.js";
import { validGpuVramGib, validModelSize, validProfileKey } from "../src/target.js";

function sseResponse(events, status = 200) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const item of events) {
        const line = typeof item === "string" ? item : JSON.stringify(item);
        controller.enqueue(encoder.encode(`data: ${line}\n\n`));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(body, { status, headers: { "content-type": "text/event-stream" } });
}

describe("target validators", () => {
  test("accepts 763B model size, profile keys, and GPU VRAM GiB", () => {
    assert.equal(validModelSize("9B"), true);
    assert.equal(validModelSize("35B"), true);
    assert.equal(validModelSize("763B"), true);
    assert.equal(validModelSize("0B"), false);
    assert.equal(validModelSize("12345B"), false);
    assert.equal(validProfileKey("hauhau-q8"), true);
    assert.equal(validProfileKey("orcarouter-31g"), true);
    assert.equal(validProfileKey("BAD KEY!"), false);
    assert.equal(validGpuVramGib(79.3), true);
    assert.equal(validGpuVramGib(0), false);
    assert.equal(validGpuVramGib(9999), false);
  });
});

describe("models catalog & resolution", () => {
  test("COLAB_MODELS exposes HauhauCS Balanced and cloudModelsFor never leaks secrets", () => {
    const ids = COLAB_MODELS.map((m) => m.id);
    for (const id of ["auto", "hauhau-q8", "hauhau-q6", "hauhau-q5", "hauhau-q4", "orcarouter-31g", "27b-q4", "9b-q6"]) {
      assert.ok(ids.includes(id), `missing ${id}`);
    }
    const secret = "sk-test-super-secret-value-12345";
    const env = { OPENUNCENSORED_API_KEY: secret, CLOUD_API_BASE: "https://api.example.com/v1", CLOUD_API_MODEL: "custom-model", CLOUD_API_KEY: "sk-custom" };
    const full = cloudModelsFor(env);
    assert.ok(full.some((m) => m.id === "cloud:openuncensored-deepseek-v4.1-flash" && m.configured));
    assert.ok(full.some((m) => m.id === "cloud:aimlapi-deepseek-v4.1-flash" && !m.configured));
    assert.ok(full.some((m) => m.id === "cloud:custom" && m.configured));
    const pubJson = JSON.stringify(publicCloudModels(env));
    assert.ok(!pubJson.includes(secret));
    assert.ok(!pubJson.includes("sk-custom"));
  });

  test("resolveRuntimeTarget picks cloud provider or colab target cleanly", () => {
    const env = { OPENUNCENSORED_API_KEY: "sk-open" };
    const colabTarget = { target: "https://foo.trycloudflare.com", host: "colab", model_size: "35B", num_ctx: 262144 };
    const colab = resolveRuntimeTarget(env, colabTarget, { selected_model: "auto", colab_profile: "auto" });
    assert.equal(colab.backend, "colab");
    assert.equal(colab.registered, colabTarget);

    const cloud = resolveRuntimeTarget(env, null, { selected_model: "cloud:openuncensored-deepseek-v4.1-flash", colab_profile: "hauhau-q5" });
    assert.equal(cloud.backend, "cloud");
    assert.equal(cloud.configured, true);
    assert.equal(cloud.registered.host, "cloud");
    assert.equal(cloud.registered.model_size, "763B");
    assert.equal(cloud.registered.cloudProvider.apiModel, "deepseek-v4.1-flash-1214-uncensored");
  });
});

describe("OpenAI translation & SSE streaming", () => {
  test("parses ChatML prompts and synthesizes tool_call IDs + response_format", () => {
    const msgs = parseChatMlPrompt("<|im_start|>system\nBe concise.<|im_end|>\n<|im_start|>user\nHi<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n");
    assert.deepEqual(msgs, [
      { role: "system", content: "Be concise." },
      { role: "user", content: "Hi" },
    ]);

    const provider = { apiModel: "qwen4-35b-a3b-uncensored", thinkingModel: "qwen4-35b-a3b-uncensored-thinking", vision: true };
    const req = toOpenAiRequest({
      think: true,
      format: { type: "object" },
      options: { num_predict: 512, temperature: 0.2, top_p: 0.9 },
      messages: [
        { role: "user", content: "Look", images: ["iVBORw0KGgo="] },
        { role: "assistant", content: "", tool_calls: [{ function: { name: "web_search", arguments: { query: "qwen4" } } }] },
        { role: "tool", content: "results" },
      ],
    }, "/api/chat", provider);
    assert.equal(req.model, "qwen4-35b-a3b-uncensored-thinking");
    assert.equal(req.reasoning_effort, "high");
    assert.deepEqual(req.response_format, { type: "json_object" });
    assert.equal(req.max_tokens, 512);
    assert.equal(req.messages[0].content[1].image_url.url, "data:image/png;base64,iVBORw0KGgo=");
    const callId = req.messages[1].tool_calls[0].id;
    assert.match(callId, /^call_\d+$/);
    assert.equal(req.messages[2].tool_call_id, callId);
  });

  test("streams reasoning_content, inline <think>, tool_calls, and usage stats", async () => {
    const provider = { baseUrl: "https://mock.invalid/v1", apiKey: "sk-key", apiModel: "deepseek-v4.1-flash-1214-uncensored", author: "OpenUncensored" };
    const chunks = [];
    const fakeFetch = async (url, init) => {
      assert.equal(url, "https://mock.invalid/v1/chat/completions");
      assert.equal(init.headers.authorization, "Bearer sk-key");
      return sseResponse([
        { choices: [{ delta: { reasoning_content: "Step 1. " } }] },
        { choices: [{ delta: { content: "<thi" } }] },
        { choices: [{ delta: { content: "nk>Step 2</think>\n\nHello " } }] },
        { choices: [{ delta: { content: "world", tool_calls: [{ index: 0, id: "tc_1", function: { name: "web_", arguments: '{"q":' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "search", arguments: '"hi"}' } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 100, completion_tokens: 25 } },
      ]);
    };
    const ac = new AbortController();
    for await (const chunk of streamCloudChat({ cloudProvider: provider, body: { messages: [{ role: "user", content: "hi" }], think: true }, signal: ac.signal, fetchImpl: fakeFetch })) {
      chunks.push(chunk);
    }
    const thinking = chunks.map((c) => c.message?.thinking || "").join("");
    const content = chunks.map((c) => c.message?.content || "").join("");
    const final = chunks.at(-1);
    assert.equal(thinking, "Step 1. Step 2");
    assert.equal(content, "Hello world");
    assert.equal(final.done, true);
    assert.equal(final.done_reason, "stop");
    assert.equal(final.prompt_eval_count, 100);
    assert.equal(final.eval_count, 25);
    assert.deepEqual(final.message.tool_calls, [{ id: "tc_1", function: { name: "web_search", arguments: { q: "hi" } } }]);
  });
});
