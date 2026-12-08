# Architecture and data boundaries

`worker/src/index.js` routes website APIs, private Colab notebook callbacks, operational logs, image generation jobs, web search, and local OpenCode agent sessions. `worker/public/` is the current website. D1 migrations define website chats, messages, checkpoints and operational state; R2 stores generated pictures and opt-in long-input source text.

`worker/src/colab-runtime.py`, `worker/src/colab-server.py`, cache helpers (`colab-cache.py`, `colab-cache-builder.py`), and resumable jobs (`colab-jobs.py`, `colab-stream-proxy.py`, `colab-web.py`) run on Google Colab. Finite authenticated transport legs reconnect to one model job using its identity and cursor. Tunnel reconnects do not restart inference. Main model requests have bounded wall time, output, context and external-request budgets. Platform terminations remain possible.

`worker/src/opencode.js` validates OpenAI-compatible messages/native tools, preserves working notes in native model-visible content, and holds tool output until terminal success. It keeps original user instructions and real tool results distinct from unverified plans. Recognized recovery uses the same model and original deadline, never an unlimited retry loop.

`client/agent/` owns Windows setup, secure relay-key storage (DPAPI CurrentUser on Windows), reviewed local tool installation, private local OpenCode history, and local child-process lifecycle. Model calls pass through the configured relay to the user's running Google Colab notebook. All AI roles use the selected model. Terminal tools run as the OS user, with approval policy rather than a filesystem sandbox.

Website authentication is workspace-key (`AUTH_MODE = "key"`) by default in public templates, or single-owner sign-in (`AUTH_MODE = "login"`).
