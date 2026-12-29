// Standalone unit tests for model catalog, Cloud API resolution, OpenAI request translation,
// and SSE streaming (runs with zero dependencies: node --test test/models-unit.test.mjs).

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { COLAB_MODELS, cloudModelsFor, getModels, publicCloudModels, resolveRuntimeTarget, selectModel } from "../src/models.js";
import { parseChatMlPrompt, streamCloudChat, toOpenAiRequest } from "../src/cloud-stream.js";
import { rawBatchDefault } from "../src/raw-options.js";
import { UpstreamError } from "../src/ollama.js";
import { validGpuVramGib, validModelFamily, validModelSize, validProfileKey } from "../src/target.js";
import { chatRequestBody, continuationPrompt, rawStopTokens, sampling, thinkSplitter } from "../src/prompt.js";
import { brandFor, logoFor } from "../public/js/brand.js";
import { shortButtonLabel } from "../public/js/model-picker.js";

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
    assert.equal(validModelFamily("muse-glimmer"), true);
    assert.equal(validModelFamily("qwen4exp"), true);
    assert.equal(validModelFamily("unknown"), false);
  });
});

describe("models catalog & resolution", () => {
  test("COLAB_MODELS exposes Muse Glimmer 1.5 and HauhauCS Balanced and cloudModelsFor never leaks secrets", () => {
    const ids = COLAB_MODELS.map((m) => m.id);
    for (const id of ["auto", "muse-q8", "muse-q6", "muse-q5", "muse-iq4", "muse-rco", "hauhau-q8", "hauhau-q6", "hauhau-q5", "hauhau-q4", "orcarouter-31g", "27b-q4", "9b-q6"]) {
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

  test("getModels and selectModel ignore silently crashed stale T4 target in D1 so user can pre-select 30B/35B models", async () => {
    const rows = new Map();
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
    rows.set("target", JSON.stringify({
      target: "http://127.0.0.1:1",
      host: "colab",
      gpu_name: "Tesla T4",
      gpu_vram_gib: 14.6,
      profile_key: "9b-q6",
      control: true,
      at: twoHoursAgo,
    }));
    const db = {
      prepare(sql) {
        let args = [];
        const stmt = {
          bind(...values) { args = values; return stmt; },
          async first() {
            if (sql.includes("FROM state WHERE k = ?1")) {
              const v = rows.get(args[0]);
              return v === undefined ? null : { v };
            }
            if (sql.includes("FROM state WHERE k = 'gen_lock'")) return null;
            return null;
          },
          async run() {
            if (sql.includes("INSERT INTO state")) rows.set(args[0], args[1]);
            else if (sql.includes("DELETE FROM state")) rows.delete(args[0]);
            return { success: true };
          },
        };
        return stmt;
      },
    };
    const env = { DB: db };
    const catalog = await (await getModels({ env })).json();
    assert.equal(catalog.colab_online, false);
    assert.equal(catalog.colab_can_switch, false);
    assert.equal(catalog.gpu_vram_gib, null);

    const pick = await selectModel({
      env,
      request: new Request("https://relay.example.invalid/v1/server/model", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "muse-q8" }),
      }),
    });
    assert.equal(pick.status, 200);
    const body = await pick.json();
    assert.equal(body.switching, false);
    assert.equal(body.selected_model, "muse-q8");
  });
});

describe("OpenAI translation & SSE streaming", () => {
  test("parses ChatML prompts and synthesizes tool_call IDs + response_format", () => {
    const msgs = parseChatMlPrompt("<|im_start|>system\nBe concise.<|im_end|>\n<|im_start|>user\nHi<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n");
    assert.deepEqual(msgs, [
      { role: "system", content: "Be concise." },
      { role: "user", content: "Hi" },
    ]);

    const contMsgs = parseChatMlPrompt("<|im_start|>user\nWrite a story<|im_end|>\n<|im_start|>assistant\n<think>plan</think>\n\nHalf answer");
    assert.equal(contMsgs.length, 3);
    assert.deepEqual(contMsgs[1], { role: "assistant", content: "Half answer" });
    assert.equal(contMsgs[2].role, "user");
    assert.match(contMsgs[2].content, /Continue directly/);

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

  test("streamCloudChat rejects premature EOF without [DONE] or finish_reason and maps max_tokens", async () => {
    const provider = { baseUrl: "https://api.example.com/v1", apiKey: "sk-test", apiModel: "demo", author: "Demo" };
    const truncated = async () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "Half" } }] })}\n\n`));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const seen = [];
    await assert.rejects(
      async () => {
        for await (const chunk of streamCloudChat({ cloudProvider: provider, body: { messages: [{ role: "user", content: "hi" }] }, signal: new AbortController().signal, fetchImpl: truncated })) {
          seen.push(chunk);
        }
      },
      (err) => err instanceof UpstreamError && err.code === "upstream_connection",
    );
    assert.equal(seen.map((c) => c.message?.content || "").join(""), "Half");

    const maxTokChunks = [];
    const maxTokFetch = async () => sseResponse([
      { choices: [{ delta: { content: "Cut" }, finish_reason: "max_tokens" }] },
    ]);
    for await (const chunk of streamCloudChat({ cloudProvider: provider, body: { messages: [{ role: "user", content: "hi" }] }, signal: new AbortController().signal, fetchImpl: maxTokFetch })) {
      maxTokChunks.push(chunk);
    }
    assert.equal(maxTokChunks.at(-1).done_reason, "length");
  });
});

describe("rawBatchDefault Muse Glimmer think normalization", () => {
  const postChat = (raw) => new Request("https://relay.example/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: raw,
  });

  test("rewrites think:false to low for muse-glimmer while preserving int64 seed and num_batch rules", async () => {
    const raw1 = '{"model":"m","think":false,"options":{"seed":9007199254740993},"messages":[{"role":"user","content":"hi"}]}';
    const out1 = await rawBatchDefault(postChat(raw1), 256, undefined, { modelFamily: "muse-glimmer" });
    assert.equal(out1.changed, true);
    assert.equal(out1.body, '{"model":"m","think":"low","options":{"seed":9007199254740993,"num_batch":256},"messages":[{"role":"user","content":"hi"}]}');

    const raw2 = '{"model":"m","think":false,"options":{"num_batch":128}}';
    const out2 = await rawBatchDefault(postChat(raw2), 256, undefined, { modelFamily: "muse-glimmer" });
    assert.equal(out2.changed, true);
    assert.equal(out2.body, '{"model":"m","think":"low","options":{"num_batch":128}}');

    const raw3 = '{"model":"m","think":false}';
    const out3 = await rawBatchDefault(postChat(raw3), null, undefined, { modelFamily: "muse-glimmer" });
    assert.equal(out3.changed, true);
    assert.equal(out3.body, '{"model":"m","think":"low"}');

    const raw4 = '{"model":"m","think":false,"options":{"num_batch":128}}';
    const out4 = await rawBatchDefault(postChat(raw4), 256, undefined, { modelFamily: "qwen35" });
    assert.equal(out4.changed, false);
  });
});

describe("Muse Glimmer 1.5 native prompt, sampling & splitter", () => {
  test("sampling and stop tokens match Glimmer 1.5", () => {
    const opts = sampling(false, 262_144, {}, 256, "muse-glimmer");
    assert.deepEqual(opts, { num_ctx: 262_144, temperature: 1.0, top_p: 0.95, top_k: 64, num_predict: 16_384, num_batch: 256 });
    assert.deepEqual(rawStopTokens("muse-glimmer"), ["<|eot|>", "<|end_of_text|>"]);
    assert.equal(rawStopTokens("qwen4exp"), null);
  });

  test("continuationPrompt renders escaped Glimmer 1.5 format", () => {
    const prompt = continuationPrompt({
      system: "Be concise.",
      messages: [
        { role: "user", content: "Check <|tag|> and <image>" },
        { role: "assistant", content: "OK" },
        { role: "user", content: "Continue" },
      ],
      partial: { thinking: "Plan step", content: "" },
      think: "medium",
      modelFamily: "muse-glimmer",
    });
    assert.ok(prompt.startsWith("<|begin_of_text|><|start|>system<|message|>You are an open source large language model trained by Meta Superintelligence Labs"));
    assert.ok(prompt.includes("Reasoning strength: 32."));
    assert.ok(prompt.includes("Check < |tag|> and < image>"));
    assert.ok(prompt.endsWith("<|start|>assistant to=self<|message|>Plan step"));

    const ansPrompt = continuationPrompt({
      system: "",
      messages: [{ role: "user", content: "Hi" }],
      partial: { thinking: "Thought", content: "Hel" },
      think: true,
      modelFamily: "muse-glimmer",
    });
    assert.ok(ansPrompt.endsWith("<|start|>assistant to=self<|message|>Thought<|eom|><|start|>assistant to=user<|message|>Hel"));
  });

  test("thinkSplitter handles chunked Glimmer <|eom|> header transition and <|eot|>", () => {
    const split = thinkSplitter({ thinking: true, modelFamily: "muse-glimmer" });
    const parts = [
      { response: "Step 1 " },
      { response: "<|eo" },
      { response: "m|><|start|>assistant to=us" },
      { response: "er<|message|>\n\nHello " },
      { response: "world<|eo" },
      { response: "t|>", done: true },
    ].map(split);
    assert.equal(parts.map((p) => p.message.thinking).join(""), "Step 1 ");
    assert.equal(parts.map((p) => p.message.content).join(""), "Hello world");
  });
});

describe("dynamic website branding (brandFor)", () => {
  test("adapts brand name, monogram, size, and cloud flag across models and offline states", () => {
    assert.deepEqual(brandFor({ server: "offline", selected_model: "auto" }), {
      shortName: "Muse", brandName: "Heretic Muse", monogram: "HM", modelSize: "30B", isCloud: false,
    });
    assert.deepEqual(brandFor({ server: "offline", selected_model: "auto", model_name: "Qwen4 35B-A3B", model_size: "35B" }), {
      shortName: "Muse", brandName: "Heretic Muse", monogram: "HM", modelSize: "30B", isCloud: false,
    });
    assert.deepEqual(brandFor({ server: "offline", selected_model: "hauhau-q5" }), {
      shortName: "Qwen", brandName: "Heretic Qwen", monogram: "HQ", modelSize: "35B", isCloud: false,
    });
    assert.deepEqual(brandFor({ server: "ready", model_name: "Muse Glimmer 1.5 30B Uncensored", model_size: "30B" }), {
      shortName: "Muse", brandName: "Heretic Muse", monogram: "HM", modelSize: "30B", isCloud: false,
    });
    assert.deepEqual(brandFor({ server: "ready", model_name: "Qwen 9B Q6_K", model_size: "9B" }), {
      shortName: "Qwen", brandName: "Heretic Qwen", monogram: "HQ", modelSize: "9B", isCloud: false,
    });
    assert.deepEqual(brandFor({ server: "ready", selected_model: "cloud:openuncensored-deepseek-v4.1-flash", active_backend: "cloud", model_size: "763B" }), {
      shortName: "DeepSeek", brandName: "Heretic DeepSeek", monogram: "HD", modelSize: "763B", isCloud: true,
    });
    assert.deepEqual(brandFor({ server: "ready", selected_model: "cloud:custom", active_backend: "cloud", model_name: "Llama-4 Scout" }), {
      shortName: "Llama-4", brandName: "Heretic Llama-4", monogram: "HL", modelSize: "35B", isCloud: true,
    });
  });

  test("maps model IDs, brand objects, and live statuses to the matching logo asset (logoFor)", () => {
    const muse = { key: "muse", src: "/logos/muse.svg", label: "Muse" };
    const qwen = { key: "qwen", src: "/logos/qwen.svg", label: "Qwen" };
    const deepseek = { key: "deepseek", src: "/logos/deepseek.svg", label: "DeepSeek" };
    const custom = { key: "custom", src: "/logos/custom.svg", label: "Custom" };

    assert.deepEqual(logoFor({ server: "offline", selected_model: "auto" }), muse);
    assert.deepEqual(logoFor("auto"), muse);
    assert.deepEqual(logoFor("muse-q6"), muse);
    assert.deepEqual(logoFor({ server: "ready", model_name: "Muse Glimmer 1.5 30B Uncensored", model_size: "30B" }), muse);

    for (const id of ["hauhau-q5", "openuncensored-q5", "orcarouter-q6", "9b-q6", "27b-q5", "cloud:openuncensored-qwen4"]) {
      assert.deepEqual(logoFor(id), qwen, id);
    }
    assert.deepEqual(logoFor({ server: "ready", model_name: "Qwen 9B Q6_K", model_size: "9B" }), qwen);

    assert.deepEqual(logoFor("cloud:openuncensored-deepseek-v4.1-flash"), deepseek);
    assert.deepEqual(logoFor(brandFor({ server: "ready", selected_model: "cloud:openuncensored-deepseek-v4.1-flash", active_backend: "cloud" })), deepseek);

    assert.deepEqual(logoFor({ server: "ready", selected_model: "cloud:custom", active_backend: "cloud", model_name: "Llama-4 Scout" }), custom);
    assert.deepEqual(logoFor(brandFor({ server: "ready", selected_model: "cloud:custom", active_backend: "cloud", model_name: "Llama-4 Scout" })), custom);

    // Queued or active Colab hot-switch immediately updates brand & logo to target profile.
    const switchingToQwen = {
      server: "ready",
      selected_model: "hauhau-q5",
      model_name: "Muse Glimmer 1.5 30B Uncensored",
      model_size: "30B",
      model_switch: { state: "switching", profile: "hauhau-q5", percent: 42 },
    };
    assert.deepEqual(brandFor(switchingToQwen), {
      shortName: "Qwen", brandName: "Heretic Qwen", monogram: "HQ", modelSize: "35B", isCloud: false,
    });
    assert.deepEqual(logoFor(switchingToQwen), qwen);

    const switchingTo9B = {
      server: "ready",
      selected_model: "9b-q6",
      model_name: "Muse Glimmer 1.5 30B Uncensored",
      model_size: "30B",
      model_switch: { state: "requested", profile: "9b-q6", percent: 0 },
    };
    assert.deepEqual(brandFor(switchingTo9B), {
      shortName: "Qwen", brandName: "Heretic Qwen", monogram: "HQ", modelSize: "9B", isCloud: false,
    });
  });

  test("shortButtonLabel renders human labels before catalog loads and during hot-switch", () => {
    assert.equal(shortButtonLabel({ selected_model: "muse-q6" }, null), "Muse Q6_K");
    assert.equal(shortButtonLabel({ selected_model: "muse-rco" }, null), "Muse RCO");
    assert.equal(shortButtonLabel({ selected_model: "hauhau-q6" }, null), "Qwen4 Q6_K_P");
    assert.equal(shortButtonLabel({ selected_model: "hauhau-q5" }, null), "Qwen4 Q5_K_P");
    assert.equal(shortButtonLabel({ selected_model: "hauhau-q4" }, null), "Qwen4 Q4_K_P");
    assert.equal(shortButtonLabel({ selected_model: "openuncensored-q8" }, null), "OU Qwen4 Q8_0");
    assert.equal(shortButtonLabel({ selected_model: "orcarouter-31g" }, null), "Orca Mix-31G");
    assert.equal(shortButtonLabel({ selected_model: "orcarouter-33g" }, null), "Orca Mix-33G");
    assert.equal(shortButtonLabel({ selected_model: "27b-q5" }, null), "27B Q5_K_P");
    assert.equal(shortButtonLabel({ selected_model: "27b-q4" }, null), "27B Q4_K_P");
    assert.equal(shortButtonLabel({ selected_model: "9b-q6" }, null), "9B Q6_K");
    assert.equal(shortButtonLabel({ selected_model: "cloud:openuncensored-deepseek-v4.1-flash" }, null), "DeepSeek-V4.1");
    assert.equal(shortButtonLabel({ selected_model: "hauhau-q5", model_switch: { state: "switching", percent: 45 } }, null), "Switching 45%");
  });

  test("chatRequestBody normalizes think:false to low only for muse-glimmer", () => {
    const glimmer = chatRequestBody({ model: "m", numCtx: 65536, messages: [{ role: "user", content: "hi" }], think: false, modelFamily: "muse-glimmer" });
    assert.equal(glimmer.think, "low");
    assert.equal(glimmer.options.num_predict, 16384);
    const qwen = chatRequestBody({ model: "m", numCtx: 65536, messages: [{ role: "user", content: "hi" }], think: false, modelFamily: "qwen35" });
    assert.equal(qwen.think, false);
  });

  test("glimmerThinkSplitter handles <|message|> split across chunks and <|eot|> inside header", () => {
    const split = thinkSplitter({ modelFamily: "muse-glimmer", thinking: true });
    const a = split({ response: "<|eom|><|start|>assistant<|mes", done: false });
    const b = split({ response: "sage|>Final answer", done: false });
    const c = split({ response: "<|eot|>", done: true });
    assert.equal(a.message.content + b.message.content + c.message.content, "Final answer");

    const splitEnd = thinkSplitter({ modelFamily: "muse-glimmer", thinking: true });
    const e1 = splitEnd({ response: "Plan<|eom|><|start|>assistant<|eot|>", done: false });
    const e2 = splitEnd({ response: "ignored trailing text", done: true });
    assert.equal(e1.message.thinking, "Plan");
    assert.equal(e1.message.content + e2.message.content, "");
  });
});
