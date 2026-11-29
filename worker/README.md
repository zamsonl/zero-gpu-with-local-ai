# Worker: deploy and sign-in notes

Run every command here from this `worker` folder. The full contract is `../CONTRACT.md`
("Owner login" covers sign-in in detail).

## Sign-in (AUTH_MODE "login")

`wrangler.toml` sets `AUTH_MODE = "login"` and the username, `OWNER_USERNAME`. The password is a
Worker secret that only the owner types, never stored in a file:

```
npx wrangler secret put OWNER_PASSWORD
```

Run it from PowerShell (in Git Bash Wrangler's login refresh can fail). Wrangler asks for the
value, stores it on Cloudflare and redeploys the current Worker with it, so no separate deploy is
needed; like a deploy, that cuts off a reply being generated, so check `/v1/health` first (below).
Any password of 4 or more characters works. Until the secret exists (4+
characters) the site stays open to anyone with the link and every page shows a warning strip with
this same command, so deploying first and setting the password afterwards never locks you out.

To change the password, run the same command again with the new value. Every device is signed
out, because sessions are signed with a key derived from the password. To remove sign-in, delete
the secret (`npx wrangler secret delete OWNER_PASSWORD`); the site is then open, with the warning.

In the app: Settings > Account shows who is signed in, "Sign out" (this browser) and "Sign out on
all devices" (every browser, this one included). With a password shorter than 12 characters it
also recommends a longer one.

Limits on wrong passwords: 5 failures from one address in 15 minutes lock that address for the
rest of the 15 minutes; 30 failures in an hour across all addresses pause sign-in for everyone
(you too) until the hour has passed. Sessions already signed in keep working during a pause. The
site-wide cap exists because a short password is easy to guess: at 30 tries an hour a 4-digit PIN
lasts about a week on average against someone guessing nonstop, so a longer password is the real
protection.

API clients and tests can keep using the `x-relay-key` header instead of signing in.

## Before a deploy

A deploy cuts off a reply that is being generated, and that reply is not saved. Ask the site only
whether one is running (public, no sign-in needed, prints True or False):

```
(Invoke-RestMethod https://<your-worker>/v1/health).busy
```

If it prints True, wait. (`/v1/status` needs a signed-in session or the relay key once the
password is set.)

## Local stack in login mode

```
node test/dev-stack.mjs --port 8800 --mock-port 11500 --state .test-state/dev-login --auth login --owner-password <made-up test value>
```

Leave out `--owner-password` to see the open site with its warning. Never use the real password
for local tests.
