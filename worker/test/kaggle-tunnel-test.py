"""The notebook's first Cloudflare quick tunnel is asked for again when Cloudflare refuses it (429),
with growing pauses, until TUNNEL_GIVE_UP_S; a tunnel replaced while serving tries once (its loop
retries). No cloudflared runs: the one-try opener, the clock and the public check are fakes."""
import ast
import pathlib
import unittest

SOURCE = (pathlib.Path(__file__).resolve().parents[1] / "src" / "kaggle-server.py").read_text(encoding="utf-8")
TREE = ast.parse(SOURCE.replace("__LAUNCH_TOKEN__", "'x'"))
CONSTANTS = {"TUNNEL_RETRY_FIRST_S", "TUNNEL_RETRY_MAX_S", "TUNNEL_GIVE_UP_S"}
NODES = [n for n in TREE.body if (isinstance(n, ast.FunctionDef) and n.name == "start_tunnel")
         or (isinstance(n, ast.Assign) and any(getattr(t, "id", None) in CONSTANTS for t in n.targets))]
REFUSED = "INF Requesting new quick Tunnel on trycloudflare.com... | quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed"


class Clock:
    def __init__(self):
        self.now = 1_000.0
        self.sleeps = []

    def time(self):
        return self.now

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


def runtime(answers):
    clock, logs, tries = Clock(), [], []

    def opener():
        tries.append(clock.now)
        return answers(len(tries))

    ns = {"time": clock, "log": logs.append, "open_quick_tunnel": opener, "public_answers": lambda url: True}
    exec(compile(ast.Module(body=NODES, type_ignores=[]), "start_tunnel", "exec"), ns)
    return ns["start_tunnel"], clock, logs, tries


class TunnelRetryTest(unittest.TestCase):
    def test_refused_twice_then_opened(self):
        start, clock, logs, tries = runtime(lambda n: (None, REFUSED) if n <= 2 else ("https://new-name.trycloudflare.com", "ok"))
        self.assertEqual(start(), "https://new-name.trycloudflare.com")
        self.assertEqual(len(tries), 3)
        self.assertEqual(clock.sleeps, [15, 30])
        self.assertTrue(all("limiting new quick tunnels (429)" in line for line in logs), logs)

    def test_gives_up_after_the_limit_with_the_reason(self):
        start, clock, logs, tries = runtime(lambda n: (None, REFUSED))
        with self.assertRaises(RuntimeError) as caught:
            start()
        # 15 + 30 + 60 + 120 + 120 + 120 + 120 = 585 s of pauses fit in 10 minutes; the next would not.
        self.assertEqual(clock.sleeps, [15, 30, 60, 120, 120, 120, 120])
        self.assertEqual(len(tries), 8)
        self.assertIn("didn't start after 8 tries", str(caught.exception))
        self.assertIn("status 429", str(caught.exception))

    def test_a_replacement_tunnel_tries_once(self):
        start, clock, logs, tries = runtime(lambda n: (None, REFUSED))
        with self.assertRaises(RuntimeError):
            start(give_up_s=0)
        self.assertEqual((len(tries), clock.sleeps), (1, []))


if __name__ == "__main__":
    unittest.main()
