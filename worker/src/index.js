// qwen-relay Worker: the chat API (/v1), the Colab relay (/_relay, /api) and the static web UI.

import { text } from "./http.js";
import { handleRelay } from "./relay.js";
import { withSecurityHeaders } from "./security.js";
import { handleV1 } from "./v1.js";

export default {
  async fetch(request, env, ctx) {
    let response;
    try {
      response = await route(request, env, ctx);
    } catch (err) {
      console.error(`${request.method} ${request.url} failed:`, err);
      response = text("internal error\n", 500);
    }
    return withSecurityHeaders(response);
  },
};

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const { pathname } = url;
  if (pathname === "/v1" || pathname.startsWith("/v1/")) return handleV1(request, env, ctx, url);
  if (pathname.startsWith("/_relay/") || pathname.startsWith("/api/")) return handleRelay(request, env, url, ctx);
  return env.ASSETS.fetch(request);
}
