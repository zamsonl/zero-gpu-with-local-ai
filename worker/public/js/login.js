// Owner sign-in (AUTH_MODE "login"). The page asks /v1/session before it fetches anything
// private; the sign-in screen (#login in index.html) is shown when a sign-in is needed, and again
// when any API call answers 401 with `sign_in`. See CONTRACT.md, "Owner login".

/** GET /v1/session, or null when the site can't be reached (the app then starts as before). */
export async function readSession() {
  try {
    const response = await fetch("/v1/session", { cache: "no-store" });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

let shown = null;

/**
 * Shows the sign-in screen in place of the app; resolves once the owner has signed in (the
 * session cookie is set by then). `lead` replaces the line under the title.
 */
export function showLogin({ lead } = {}) {
  if (shown) return shown;
  const root = document.documentElement;
  const app = document.getElementById("app");
  const view = document.getElementById("login");
  const form = document.getElementById("login-form");
  const username = document.getElementById("login-username");
  const password = document.getElementById("login-password");
  const remember = document.getElementById("login-remember");
  const error = document.getElementById("login-error");
  const submit = document.getElementById("login-submit");
  const title = document.title;
  if (lead) document.getElementById("login-lead").textContent = lead;

  root.dataset.auth = "signed-out";
  app.hidden = true;
  app.inert = true;
  view.hidden = false;
  const appName = document.getElementById("login-app")?.textContent?.trim() || "Heretic Muse";
  document.title = `Sign in – ${appName}`;
  (username.value ? password : username).focus();

  const fail = (message, field) => {
    error.textContent = message;
    error.hidden = false;
    for (const input of [username, password]) {
      if (input === field || field === true) input.setAttribute("aria-invalid", "true");
      else input.removeAttribute("aria-invalid");
    }
    if (field && field !== true) field.focus();
    else if (field === true) password.select();
  };

  shown = new Promise((resolve) => {
    let busy = false;
    const listening = new AbortController();
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (busy) return;
      if (!username.value.trim()) return fail("Enter your username.", username);
      if (!password.value) return fail("Enter your password.", password);
      busy = true;
      submit.disabled = true;
      submit.textContent = "Signing in…";
      error.hidden = true;
      try {
        const response = await fetch("/v1/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: username.value, password: password.value, remember: remember.checked }),
          cache: "no-store",
        });
        if (response.ok) {
          listening.abort();
          password.value = "";
          error.hidden = true;
          for (const input of [username, password]) input.removeAttribute("aria-invalid");
          delete root.dataset.auth;
          view.hidden = true;
          app.hidden = false;
          app.inert = false;
          document.title = title;
          shown = null;
          resolve();
          return;
        }
        let body = null;
        try {
          body = (await response.json()).error;
        } catch {
          // not the relay's JSON (a proxy or the platform answered)
        }
        if (response.status === 401) fail("Wrong username or password.", true);
        else if (response.status === 429) fail(body?.message ?? "Too many sign-in attempts. Try again later.", true);
        else fail(body?.message ?? `Couldn't sign in: the site answered HTTP ${response.status}.`, true);
      } catch {
        fail("Can't reach the site. Check your internet connection.", true);
      } finally {
        busy = false;
        submit.disabled = false;
        submit.textContent = "Sign in";
      }
    }, { signal: listening.signal });
  });
  return shown;
}

/** Signs this browser out, or (`everywhere`) every device. A 401 means it already was. */
export async function signOut({ everywhere = false } = {}) {
  const response = await fetch(everywhere ? "/v1/logout-all" : "/v1/logout", { method: "POST", cache: "no-store" });
  if (response.ok || response.status === 401) return;
  let message = null;
  try {
    message = (await response.json()).error?.message;
  } catch {
    // not JSON
  }
  throw new Error(message ?? `The site answered HTTP ${response.status}.`);
}
