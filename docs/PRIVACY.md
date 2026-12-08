# Privacy and credentials

## Quick Start

The supplied public GitHub Pages app is static: your browser connects directly to your own Google Colab notebook using its private per-session key. You may instead use the included `web/index.html` locally. The notebook prints credentials in a URL fragment; keep the whole link and notebook output private. Chats stay in that browser's IndexedDB and can be exported/imported. Hosted and local copies have separate storage. No maintainer Worker or GPU account is used.

## Advanced Setup

- Public source/ZIP templates contain no maintainer endpoint, API token, Cloudflare database ID, private notebook link, chat export or remembered credential.
- Configure your own deployment. Its configured downloadable connector and Colab notebooks necessarily contain that deployment's public origin, but no relay key or secret. `deployment.local.json` and live `.dev.vars` are ignored.
- Your `RELAY_KEY` goes over HTTPS in request headers (`x-relay-key` or `Authorization: Bearer ...`). It is not sent to the model, embedded in notebook source, saved in D1, or passed into OpenCode/browser child environments. In Colab, store it in Colab Secrets as `QWEN_RELAY_KEY` (or type it into the hidden prompt). On Windows, the local OpenCode helper stores remembered keys using DPAPI CurrentUser; other systems have no plaintext-storage fallback.
- Persistent Google Drive caches (`/content/drive/MyDrive/heretic-qwen-cache`) contain upstream model weights, Ollama, `cloudflared`, and manifests — never prompts, project files, keys, or conversations.
- Website chat/history lives in the deployer's D1/R2. Local OpenCode conversations, thinking and tool results live under the isolated local project directory. The relay and Google Colab process model traffic; choose providers/deployments you trust.
- Local tools can expose data if approved. Credential path deny rules, browser isolation and approval prompts reduce risk but do not make OS commands a sandbox. Review actions before approval.
- Keep notebooks private. Never publish a notebook with live credentials, logs containing connection capabilities, or populated cell outputs. Templates have empty outputs.

Deleting a browser tab or stopping a response does not prove GPU shutdown. Check Google Colab and disconnect the runtime when finished. Deleting local saved credentials does not rotate your Cloudflare Worker's `RELAY_KEY`; rotate it with `npx wrangler secret put RELAY_KEY` when needed.
