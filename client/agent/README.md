# Local coding agent

Use OpenCode with Qwen hosted on your Google Colab notebook via your Cloudflare relay. No local Ollama or model weights are needed.

## Start

1. *(Once, recommended)* Run `heretic-qwen-colab-cache.ipynb` on a free **CPU Colab runtime** to save Ollama, cloudflared, and your chosen model profile(s) in Google Drive (`/content/drive/MyDrive/heretic-qwen-cache`).
2. Start `heretic-qwen-colab.ipynb` on a Colab **GPU runtime** (`Runtime → Run all`). It auto-selects the model for your GPU (`T4 → 9B Q6_K`, `L4 → 27B Q4_K_P`, `A100 → 27B Q5_K_P`) and reuses your Google Drive cache.
3. Install Node.js 20+ with npm, extract the ZIP, and double-click **Start Qwen OpenCode.cmd**.
4. Choose your project folder, allow installation of missing reviewed OpenCode and Playwright tools if wanted, and paste your **Relay Key** (the same `QWEN_RELAY_KEY` in Colab Secrets; stored encrypted with Windows DPAPI).
5. Click **Start Qwen**. Once Colab reports Ready, OpenCode opens in its own terminal configured to the server's live context window.

For terminal setup, run `node opencode.mjs --setup`. Use `--continue` or `--session ID` to resume saved local history. Use `--forget-relay-key` to clear the saved DPAPI key. See [OPENCODE.md](OPENCODE.md) for advanced options.

## Privacy, approvals and shutdown

Tools run on your computer. **Terminal commands are not a filesystem sandbox.** Review approvals carefully. Credential paths are denied by policy. Playwright uses an isolated sandboxed browser.

Closing OpenCode leaves your Colab notebook running so web chat or follow-up coding sessions can keep using it. Click **Stop Colab server** in the setup window (or pass `--shutdown-on-exit`), and disconnect the runtime in Google Colab when finished.
