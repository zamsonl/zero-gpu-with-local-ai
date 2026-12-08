// Colab notebook startup and runtime operational logs.
import { HttpError, json } from "./http.js";
import { readState } from "./server-control.js";
import { HOSTS } from "./target.js";
import { settings } from "./config.js";
import { readPreferences } from "./preferences.js";

const keyFor = (host) => `server_log:${host}`;

export async function serverLog({ env, url }) {
  const explicit = url?.searchParams.get("host");
  if (explicit && !HOSTS.includes(explicit)) throw new HttpError(400, "bad_request", "Unknown notebook host.");
  const host = "colab";
  const [reported, preferences] = await Promise.all([readState(env.DB, keyFor(host)), readPreferences(env.DB, env)]);
  const { colabUrl } = settings(env);
  const page = preferences?.colab_url || colabUrl || null;
  if (reported) {
    return json({
      host,
      source: "reported",
      run_id: reported.run_id,
      log: reported.lines.join("\n"),
      truncated: reported.truncated,
      status: reported.status,
      failure: null,
      url: page,
      started_at: reported.started_at,
      updated_at: reported.updated_at,
    });
  }
  return json({
    host,
    source: "unavailable",
    run_id: null,
    log: "",
    truncated: false,
    status: null,
    failure: null,
    url: page,
    started_at: null,
    updated_at: null,
    message: "Waiting for the Colab notebook to send logs. Open Colab and press Runtime → Run all.",
  });
}
