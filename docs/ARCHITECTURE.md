# Architecture and data boundaries

## Quick Start

`server/server.py` runs inside your Google Colab notebook, starts Ollama and an authenticated gatekeeper behind a Cloudflare quick tunnel, and prints a link to the supplied `web/index.html` chat app. Browser requests go directly to your notebook's tunnel address with your session key. Chats remain in browser IndexedDB; the optional `cli/chat.mjs` keeps local history. No Worker deployment, D1 or R2 is needed. Quick Start omits compaction, persistent Google Drive caching, image generation and the local coding agent.

## Advanced Setup

The sections below describe the optional full workspace.

`worker/src/index.js` routes website APIs, private Colab notebook callbacks, operational logs, image generation jobs, web search, and local OpenCode agent sessions. `worker/public/` is the current website. D1 migrations define website chats, messages, checkpoints and operational state; R2 stores generated pictures and opt-in long-input source text.

`worker/src/colab-runtime.py`, `worker/src/colab-server.py`, `worker/src/colab-cache.py`, `worker/src/colab-jobs.py`, `worker/src/colab-stream-proxy.py`, and `worker/src/colab-web.py` run on the Google Colab GPU notebook. Finite authenticated transport legs reconnect to one model job using its identity and cursor. Tunnel reconnects do not restart inference. Main model requests have bounded wall time, output, context and external-request budgets. Platform terminations remain possible.

`worker/src/colab-cache-builder.py` runs once on a free CPU Colab runtime (`heretic-qwen-colab-cache.ipynb`) to populate a SHA256-verified persistent cache in Google Drive (`/content/drive/MyDrive/heretic-qwen-cache`) containing shared Ollama + `cloudflared`, per-profile model GGUF/projector files, and optional official Qwen-Image 2.1 weights. On GPU startup, `colab-server.py` auto-selects the model profile from GPU VRAM (T4 16 GB → 9B Q6_K; L4 24 GB → 27B Q4_K_P; A100/H100 40–80 GB → 27B Q5_K_P), mounts Google Drive, and copies verified weights onto local Colab SSD with bounded page-cache eviction (`posix_fadvise`) so container RAM stays low.

`worker/src/opencode.js` validates OpenAI-compatible messages/native tools, preserves working notes in native model-visible content, and holds tool output until terminal success. It keeps original user instructions and real tool results distinct from unverified plans. Recognized recovery uses the same model and original deadline, never an unlimited retry loop.

`client/agent/` owns Windows setup, secure relay-key storage (DPAPI CurrentUser on Windows), reviewed local tool installation, private local OpenCode history, and local child-process lifecycle. Model calls pass through the configured relay to the user's running Google Colab notebook. All AI roles use the selected model. Terminal tools run as the OS user, with approval policy rather than a filesystem sandbox.

Website authentication is either workspace-key (`AUTH_MODE = "key"`, default in public templates) or single-owner sign-in (`AUTH_MODE = "login"`).

### Long sessions

Advanced web and OpenCode model jobs allow up to two hours, including prompt processing. Five-minute transport legs resume the same job and cursor rather than starting inference again. Active jobs keep the notebook's idle watcher awake. After updating, restart the Colab server notebook and reopen the local helper to use the new runtime and client settings.

Elapsed session time is different from context capacity. The selected model still has a finite token window; automatic compaction uses that same model and keeps the original transcript. Summaries are not a guarantee of perfect recall. Quick Start has no compaction and is not the long-memory path.

Thinking windows, recovery attempts, repeated tool cycles and external connection calls are bounded. Exhausted budgets stop with saved progress rather than retrying forever. Platform shutdowns, lost connections and context or memory exhaustion can still interrupt work. The two-hour deadline is covered by simulated-time tests; it is not a guarantee of two hours of uninterrupted GPU availability.
