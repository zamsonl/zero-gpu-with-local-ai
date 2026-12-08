# OpenCode with Google Colab Qwen

Run the reviewed OpenCode 1.19.5 CLI against your Google Colab Qwen server through your Cloudflare relay.

## Quick start

```powershell
node opencode.mjs --setup
```

Or double-click **Start Qwen OpenCode.cmd** on Windows to launch the guided setup window.

## CLI options

- `--folder PATH`: Project folder for OpenCode.
- `--setup`: Interactive guided setup (installs missing OpenCode / Playwright tools if approved).
- `--no-browser`: Skip isolated Playwright browser tools.
- `--with-browser --browser chrome|msedge|chromium`: Enable isolated Playwright browser tools.
- `--continue`: Resume the latest saved OpenCode conversation for this folder.
- `--session ID`: Resume a specific saved OpenCode conversation.
- `--relay-key-file PATH`: Read `QWEN_RELAY_KEY` from a local file instead of prompting.
- `--no-remember-key`: Do not read or save the Windows DPAPI key file.
- `--forget-relay-key`: Remove the saved Windows DPAPI key file (`~/.qwen/relay-key.dpapi.json`) and exit.
- `--shutdown-on-exit`: Request Colab server shutdown when OpenCode closes.

## Thinking modes

Press **Ctrl+T** inside OpenCode (or run `/variants`) to cycle between:
- `fast` (no thinking)
- `light` (low effort)
- `normal` (balanced, default)
- `deep` (high effort)

## Model profiles & Google Drive cache

OpenCode automatically adopts whatever model and context window your running Colab notebook loaded:
- **Colab Free T4 (16 GB)**: Qwen3.5 9B Q6_K, up to 32,768 context
- **Colab L4 (24 GB)**: Qwen3.8 27B Q4_K_P, up to 65,536 context
- **Colab A100/H100 (40–80 GB)**: Qwen3.8 27B Q5_K_P, up to 98,304–131,072 context

Run `heretic-qwen-colab-cache.ipynb` once on a CPU Colab runtime to cache models and Ollama in Google Drive so fresh Colab VMs skip external downloads.
