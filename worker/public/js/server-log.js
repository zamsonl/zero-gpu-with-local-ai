// Operational logs from Google Colab. Updates follow the bottom unless the person scrolls up.

import { ServerLogFeed } from "./server-log-feed.js";
import { copyFromButton } from "./clipboard.js";
import { h, icon } from "./dom.js";
import { animateDialogDismissal, dismiss } from "./motion.js";
import { timeAgo } from "./time.js";

const RUN_STATES = {
  RUNNING: "Running",
  COMPLETE: "Finished",
  ERROR: "Failed",
};

export function openServerLog() {
  const close = h("button", { class: "icon-button", type: "button", "aria-label": "Close", title: "Close (Esc)" }, icon("close"));
  const subtitle = h("span", { text: "Loading…" });
  const body = h("pre", { class: "file-dialog-body server-log-body", tabindex: "0", "aria-live": "off" });
  const refresh = h("button", { class: "button", type: "button" }, icon("regenerate"), h("span", { text: "Refresh" }));
  const copy = h("button", { class: "button", type: "button" }, icon("copy"), h("span", { class: "button-label", text: "Copy" }));
  const notebookLabel = h("span", { text: "Open on Colab" });
  const notebook = h("a", { class: "button", target: "_blank", rel: "noopener noreferrer", hidden: true }, notebookLabel, icon("external"));
  const dialog = h(
    "dialog",
    { class: "dialog file-dialog server-log-dialog", "aria-labelledby": "server-log-title" },
    h(
      "div",
      { class: "file-dialog-head" },
      icon("monitor"),
      h("div", { class: "file-dialog-title" }, h("strong", { id: "server-log-title", text: "Server log" }), subtitle),
      close,
    ),
    body,
    h("div", { class: "file-dialog-foot" }, notebook, h("span", { class: "settings-spacer" }), copy, refresh),
  );

  let text = "";
  let closed = false;
  const feed = new ServerLogFeed("colab", ({ result, error }) => {
    if (error) {
      subtitle.textContent = `Reconnecting: ${error.message}`;
      return;
    }
    const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
    text = result.log || "";
    body.textContent = text || result.message || (result.status ? "Waiting for the Colab notebook's first log update…" : "No Colab log yet. Start your Colab notebook to begin.");
    if (result.truncated) body.prepend(h("span", { class: "server-log-cut", text: "… showing the latest lines; earlier output is in Colab\n" }));
    const state = RUN_STATES[result.status] ?? null;
    subtitle.textContent = [
      "Colab",
      state,
      result.started_at ? `started ${timeAgo(result.started_at)}` : null,
      result.updated_at ? `last update ${timeAgo(result.updated_at)}` : null,
      result.failure ? result.failure : null,
    ]
      .filter(Boolean)
      .join(" · ");
    if (result.url) {
      notebook.href = result.url;
      notebook.hidden = false;
    }
    if (atBottom) body.scrollTop = body.scrollHeight;
  });

  refresh.addEventListener("click", async () => {
    refresh.disabled = true;
    await feed.refresh();
    if (!closed) refresh.disabled = false;
  });
  copy.addEventListener("click", () => copyFromButton(copy, text));
  close.addEventListener("click", () => dismiss(dialog));
  animateDialogDismissal(dialog);
  dialog.addEventListener("close", () => {
    closed = true;
    feed.stop();
    dialog.remove();
  });
  document.body.append(dialog);
  dialog.showModal();
  close.focus();
  feed.start();
}
