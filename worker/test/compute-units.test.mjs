import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  classifyGpuTier,
  computeCalibrationSuggestion,
  getComputeUnits,
  putComputeUnits,
  readComputeUnitsStatus,
  recordCuBoot,
  recordCuCheckin,
  recordCuRegister,
  recordCuUnregister,
  runTotalSeconds,
} from "../src/compute-units.js";
import { colabServerState, liveComputeUnits, parseColabResourcesText } from "../public/js/compute-units-ui.js";

function memoryDb() {
  const rows = new Map();
  return {
    rows,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...values) {
          args = values;
          return stmt;
        },
        async first() {
          if (sql.includes("SELECT v FROM state WHERE k = ?1")) {
            const v = rows.get(args[0]);
            return v === undefined ? null : { v };
          }
          return null;
        },
        async run() {
          if (sql.includes("INSERT INTO state")) {
            rows.set(args[0], args[1]);
          } else if (sql.includes("DELETE FROM state")) {
            rows.delete(args[0]);
          }
          return { success: true };
        },
      };
      return stmt;
    },
  };
}

function jsonReq(method, body) {
  return new Request("https://relay.example.invalid/v1/compute-units", {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("GPU tier classification", () => {
  test("classifies all Colab GPU tiers accurately", () => {
    assert.equal(classifyGpuTier("Tesla T4", 15.1).id, "t4");
    assert.equal(classifyGpuTier("NVIDIA L4", 22.5).id, "l4");
    assert.equal(classifyGpuTier("G4 (RTX PRO 6000 96GB)", 95).id, "g4");
    assert.equal(classifyGpuTier("NVIDIA RTX PRO 6000 Blackwell Server Edition", 95).id, "g4");
    assert.equal(classifyGpuTier("NVIDIA A100-SXM4-40GB", 39.6).id, "a100_40gb");
    assert.equal(classifyGpuTier("A100 40GB", 39.6).id, "a100_40gb");
    assert.equal(classifyGpuTier("NVIDIA A100-SXM4-80GB", 79.3).id, "a100_80gb");
    assert.equal(classifyGpuTier("NVIDIA A100", 80).id, "a100_80gb");
    assert.equal(classifyGpuTier("NVIDIA H100 80GB HBM3", 79.6).id, "h100");
    assert.equal(classifyGpuTier("Tesla V100-SXM2-16GB", 15.8).id, "v100");
    assert.equal(classifyGpuTier("Unknown Accelerator", null).id, "other");
  });
});

describe("precision Colab CU lifecycle accounting", () => {
  test("captures pre-registration boot time and ignores failed preflights", async () => {
    const db = memoryDb();
    const t0 = 1_700_000_000_000;
    await recordCuBoot(db, { stage: "installing" }, t0);
    await recordCuBoot(db, { stage: "failed" }, t0 + 15_000);
    await recordCuBoot(db, { stage: "installing" }, t0 + 30_000);
    await recordCuBoot(db, { stage: "downloading" }, t0 + 60_000);
    await recordCuRegister(db, {
      target: "https://t1.trycloudflare.com",
      gpu_name: "NVIDIA A100-SXM4-40GB",
      gpu_vram_gib: 39.6,
    }, t0 + 90_000);

    const status = await readComputeUnitsStatus(db, { colabServer: "ready" }, t0 + 90_000);
    assert.equal(status.active.tier, "a100_40gb");
    assert.equal(status.active.total_elapsed_s, 60);
  });

  test("preserves elapsed seconds across tunnel replacement and settles old rate on tier switch", async () => {
    const db = memoryDb();
    const env = { DB: db };
    const t0 = 1_700_000_000_000;
    const realNow = Date.now;
    Date.now = () => t0;
    try {
      await putComputeUnits({ env, request: jsonReq("PUT", { balance_cu: 100, rates: { a100_40gb: 12, l4: 4 } }) });
      const runId = "0123456789abcdef01234567";
      await recordCuRegister(db, { target: "https://old.trycloudflare.com", gpu_name: "A100 40GB", run_id: runId, uptime_s: 0 }, t0);
      // 30 minutes later: tunnel URL changes with same run_id.
      await recordCuRegister(db, { target: "https://new.trycloudflare.com", gpu_name: "A100 40GB", run_id: runId, uptime_s: 1800 }, t0 + 1800_000);
      let s = await readComputeUnitsStatus(db, { colabServer: "ready" }, t0 + 1800_000);
      assert.equal(s.active.total_elapsed_s, 1800);
      assert.equal(s.remaining_cu, 94);

      // Mid-run tier change settles prior 1800s at 12 CU/hr (= 6 CU) before switching to 4 CU/hr.
      await recordCuRegister(db, { target: "https://new.trycloudflare.com", gpu_name: "NVIDIA L4", run_id: runId, uptime_s: 1800 }, t0 + 1800_000);
      s = await readComputeUnitsStatus(db, { colabServer: "ready" }, t0 + 3600_000);
      assert.equal(s.active.tier, "l4");
      assert.equal(s.remaining_cu, 92); // 100 - 6 (A100 0.5h) - 2 (L4 0.5h)
      assert.equal(s.active.session_burned_cu, 8); // 6 CU + 2 CU exact across rate change

      await recordCuUnregister(db, { target: "https://new.trycloudflare.com", run_id: runId, uptime_s: 3600, reason: "requested" }, t0 + 3600_000);
      const afterStop = await readComputeUnitsStatus(db, { colabServer: "offline" }, t0 + 3600_000);
      assert.equal(afterStop.history[0].burned_cu, 8);
    } finally {
      Date.now = realNow;
    }
  });

  test("putComputeUnits finalizes silently crashed session instead of calibrating dead offline hours, and getComputeUnits honors freshCheckin", async () => {
    const db = memoryDb();
    const env = { DB: db };
    const t0 = 1_700_000_000_000;
    const realNow = Date.now;
    Date.now = () => t0;
    try {
      await putComputeUnits({ env, request: jsonReq("PUT", { balance_cu: 100, rates: { a100_40gb: 12 } }) });
      const target = "https://stale-target.example.invalid";
      const runId = "deadbeef0123456789abcdef";
      db.rows.set("target", JSON.stringify({ target, at: new Date(t0).toISOString() }));
      await recordCuRegister(db, { target, gpu_name: "A100 40GB", run_id: runId, uptime_s: 0 }, t0);
      await recordCuCheckin(db, { target, run_id: runId, uptime_s: 595 }, t0 + 595_000);

      // 55s after last CU checkin (>35s grace) while server_idle is fresh (within 90s): getComputeUnits stays alive.
      db.rows.set("server_idle", JSON.stringify({ target, idle_s: 10, at: new Date(t0 + 620_000).toISOString() }));
      Date.now = () => t0 + 650_000;
      const duringHiccup = await (await getComputeUnits({ env })).json();
      assert.equal(duringHiccup.active.is_alive, true);

      // 5 hours later without unregistering (`target` still in D1!): user syncs balance to 98.00 CU (2.00 CU used over ~600s).
      Date.now = () => t0 + 5 * 3600_000;
      const synced = await (await putComputeUnits({
        env,
        request: jsonReq("PUT", { balance_cu: 98, auto_calibrate: true }),
      })).json();
      assert.equal(synced.active, null);
      assert.equal(synced.history.length, 1);
      assert.equal(synced.history[0].reason, "disconnected");
      assert.equal(synced.history[0].duration_s, 600);
      assert.equal(synced.calibrated.available, true);
      assert.equal(synced.calibrated.elapsed_s, 600);
      assert.equal(synced.calibrated.measured_rate, 12);
    } finally {
      Date.now = realNow;
    }
  });

  test("freezes billing at last_seen + 5s on silent crash and auto-finalizes after 3 minutes", async () => {
    const db = memoryDb();
    const env = { DB: db };
    const t0 = 1_700_000_000_000;
    const realNow = Date.now;
    Date.now = () => t0;
    try {
      await putComputeUnits({ env, request: jsonReq("PUT", { balance_cu: 100, rates: { a100_40gb: 12 } }) });
      const runId = "abcdef0123456789abcdef01";
      await recordCuRegister(db, { target: "https://crash.trycloudflare.com", gpu_name: "A100 40GB", run_id: runId, uptime_s: 0 }, t0);
      // Heartbeat at 600 s (10 min).
      await recordCuCheckin(db, { target: "https://crash.trycloudflare.com", run_id: runId, uptime_s: 600 }, t0 + 600_000);
      // Silent crash: 5 hours later when offline, billed duration is capped at 605 s (= 2.0167 CU).
      const later = t0 + 5 * 3600_000;
      const capped = runTotalSeconds({ started_ms: t0, last_seen_ms: t0 + 600_000, max_uptime_s: 600 }, false, later);
      assert.equal(capped, 605);
      const status = await readComputeUnitsStatus(db, { colabServer: "offline" }, later);
      assert.equal(status.active, null);
      assert.equal(status.history.length, 1);
      assert.equal(status.history[0].reason, "disconnected");
      assert.equal(status.history[0].duration_s, 605);
      assert.ok(Math.abs(status.remaining_cu - (100 - (605 / 3600) * 12)) < 0.001);
    } finally {
      Date.now = realNow;
    }
  });

  test("mid-session balance sync advances settled_s to prevent double deduction", async () => {
    const db = memoryDb();
    const env = { DB: db };
    const t0 = 1_700_000_000_000;
    const realNow = Date.now;
    Date.now = () => t0;
    try {
      await putComputeUnits({ env, request: jsonReq("PUT", { balance_cu: 100, rates: { a100_40gb: 12 } }) });
      const runId = "11223344556677889900aabb";
      const target = "https://sync.trycloudflare.com";
      db.rows.set("target", JSON.stringify({ target, at: new Date(t0).toISOString() }));
      await recordCuRegister(db, { target, gpu_name: "A100 40GB", run_id: runId, uptime_s: 0 }, t0);
      await recordCuCheckin(db, { target, run_id: runId, uptime_s: 1795 }, t0 + 1795_000);
      // 30 minutes later user syncs exact balance to 80.00 CU.
      Date.now = () => t0 + 1800_000;
      await putComputeUnits({ env, request: jsonReq("PUT", { balance_cu: 80 }) });
      // Another 30 minutes later the VM cleanly unregisters at total uptime 3600 s (only the new 1800 s = 6 CU deducted!).
      await recordCuUnregister(db, { target, run_id: runId, uptime_s: 3600, reason: "requested" }, t0 + 3600_000);
      const status = await readComputeUnitsStatus(db, { colabServer: "offline" }, t0 + 3600_000);
      assert.equal(status.remaining_cu, 74); // 80 - 6, NOT 80 - 12
      assert.equal(status.history[0].duration_s, 3600);
      assert.equal(status.history[0].burned_cu, 12);
    } finally {
      Date.now = realNow;
    }
  });

  test("two-point empirical calibration derives exact CU/hr and manual rate skips auto-overwrite", async () => {
    const db = memoryDb();
    const env = { DB: db };
    const t0 = 1_700_000_000_000;
    const realNow = Date.now;
    Date.now = () => t0;
    try {
      await putComputeUnits({ env, request: jsonReq("PUT", { balance_cu: 100 }) });
      const runId = "aabbccddeeff001122334455";
      const target = "https://cal.trycloudflare.com";
      db.rows.set("target", JSON.stringify({ target, at: new Date(t0).toISOString() }));
      await recordCuRegister(db, { target, gpu_name: "NVIDIA A100-SXM4-40GB", run_id: runId, uptime_s: 0 }, t0);
      await recordCuCheckin(db, { target, run_id: runId, uptime_s: 5395 }, t0 + 5395_000);
      // 1.5 hours later user sees 82.36 CU in Colab (17.64 CU burned -> exact 11.7600 CU/hr).
      Date.now = () => t0 + 5400_000;
      const res = await putComputeUnits({ env, request: jsonReq("PUT", { balance_cu: 82.36, auto_calibrate: true }) });
      const body = await res.json();
      assert.equal(body.calibrated.available, true);
      assert.equal(body.calibrated.tier, "a100_40gb");
      assert.equal(body.calibrated.measured_rate, 11.76);
      assert.equal(body.rates.a100_40gb, 11.76);
      assert.equal(body.rate_sources.a100_40gb, "calibrated");

      // Long-running session (2h after initial registration) still reports is_alive via fresh checkin.
      await recordCuCheckin(db, { target, run_id: runId, uptime_s: 7195 }, t0 + 7195_000);
      Date.now = () => t0 + 7200_000;
      const getLive = await (await getComputeUnits({ env })).json();
      assert.equal(getLive.active.is_alive, true);
      assert.equal(getLive.active.total_elapsed_s, 7200);

      // Explicit manual rate must NOT be overwritten by auto_calibrate in the same PUT.
      const manualRes = await putComputeUnits({
        env,
        request: jsonReq("PUT", { balance_cu: 75, auto_calibrate: true, rates: { a100_40gb: 13.5 } }),
      });
      const manualBody = await manualRes.json();
      assert.equal(manualBody.rates.a100_40gb, 13.5);
      assert.equal(manualBody.rate_sources.a100_40gb, "manual");
      assert.equal(manualBody.calibrated, undefined);
    } finally {
      Date.now = realNow;
    }
  });

  test("renewal top-up (+100 CU) preserves calibration anchor delta", async () => {
    const db = memoryDb();
    const env = { DB: db };
    const t0 = 1_700_000_000_000;
    const realNow = Date.now;
    Date.now = () => t0;
    try {
      await putComputeUnits({ env, request: jsonReq("PUT", { balance_cu: 50, plan_total_cu: 100 }) });
      await recordCuRegister(db, { target: "https://topup.example.invalid", gpu_name: "A100 40GB", uptime_s: 0 }, t0);
      await recordCuUnregister(db, { target: "https://topup.example.invalid", uptime_s: 3600, reason: "idle" }, t0 + 3600_000);
      Date.now = () => t0 + 3600_000;
      const afterTopup = await (await putComputeUnits({ env, request: jsonReq("PUT", { add_cu: 100 }) })).json();
      assert.equal(afterTopup.anchor.balance_cu, 150);
      assert.equal(afterTopup.anchor.tier_seconds.a100_40gb, 3600);
      const getRes = await (await getComputeUnits({ env })).json();
      assert.equal(getRes.configured, true);
      assert.ok(Math.abs(getRes.remaining_cu - (150 - 9.59)) < 0.01);
      // Calibration still sees 1h on A100 40GB against adjusted anchor 150 -> actual burned 11.76.
      const suggestion = computeCalibrationSuggestion(
        { configured: true, anchor: afterTopup.anchor, rates: afterTopup.rates, active: null },
        150 - 11.76,
        false,
        t0 + 3600_000,
      );
      assert.equal(suggestion.available, true);
      assert.equal(suggestion.measured_rate, 11.76);
    } finally {
      Date.now = realNow;
    }
  });

  test("computeCalibrationSuggestion rejects unrealistic per-tier outlier rates", () => {
    const t0 = 1_700_000_000_000;
    const base = {
      configured: true,
      rates: { a100_40gb: 9.59, t4: 1.96 },
      active: null,
    };
    // 4.54 CU burned over 696.66 s (~23.44 CU/hr) must be rejected for A100 40GB (max 16.5).
    const badA100 = computeCalibrationSuggestion(
      { ...base, anchor: { balance_cu: 89.6, at_ms: t0, tier_seconds: { a100_40gb: 696.66 } } },
      85.06,
      false,
      t0 + 696_660,
    );
    assert.equal(badA100.available, false);

    // 15 CU/hr must be rejected for T4 (max 4.0).
    const badT4 = computeCalibrationSuggestion(
      { ...base, anchor: { balance_cu: 100, at_ms: t0, tier_seconds: { t4: 3600 } } },
      85,
      false,
      t0 + 3600_000,
    );
    assert.equal(badT4.available, false);

    // Realistic 9.59 CU/hr on A100 40GB is accepted.
    const goodA100 = computeCalibrationSuggestion(
      { ...base, anchor: { balance_cu: 100, at_ms: t0, tier_seconds: { a100_40gb: 3600 } } },
      90.41,
      false,
      t0 + 3600_000,
    );
    assert.equal(goodA100.available, true);
    assert.equal(goodA100.measured_rate, 9.59);
  });

  test("parseColabResourcesText parses Colab View resources output", () => {
    const pasted = `You are subscribed to Google AI Pro.
Available: 82.66 compute units
Usage rate: approximately 9.59 per hour
GPU RAM
27.1 / 40.0 GB`;
    assert.deepEqual(parseColabResourcesText(pasted), {
      balanceCu: 82.66,
      rateCuPerHr: 9.59,
      gpuVramGb: 40,
    });
    assert.deepEqual(parseColabResourcesText("Currently using 4.82 compute units per hour"), {
      balanceCu: null,
      rateCuPerHr: 4.82,
      gpuVramGb: null,
    });
    assert.deepEqual(parseColabResourcesText(""), {
      balanceCu: null,
      rateCuPerHr: null,
      gpuVramGb: null,
    });
  });
});

describe("client-side liveComputeUnits interpolation", () => {
  test("interpolates smoothly while alive and caps extrapolation at 45 seconds", () => {
    const cu = {
      configured: true,
      remaining_cu: 50,
      plan_total_cu: 100,
      rates: { a100_40gb: 12, l4: 4, t4: 2 },
      active: {
        tier: "a100_40gb",
        label: "A100 40GB",
        rate_cu_per_hr: 12,
        total_elapsed_s: 100,
        session_burned_cu: 1,
        is_alive: true,
      },
    };
    const at30 = liveComputeUnits(cu, "ready", 1000, 31_000);
    assert.equal(at30.isLive, true);
    assert.equal(at30.extraS, 30);
    assert.ok(Math.abs(at30.remainingCu - 49.9) < 1e-9);
    assert.equal(at30.sessionElapsedS, 130);

    const at5min = liveComputeUnits(cu, "ready", 1000, 301_000);
    assert.equal(at5min.extraS, 45);
    assert.ok(Math.abs(at5min.remainingCu - (50 - (45 / 3600) * 12)) < 1e-9);

    const offline = liveComputeUnits({ ...cu, active: { ...cu.active, is_alive: false } }, "offline", 1000, 31_000);
    assert.equal(offline.isLive, false);
    assert.equal(offline.remainingCu, 50);

    assert.equal(colabServerState({ server: "ready", colab_server: "offline" }), "offline");
    assert.equal(colabServerState({ server: "unregistered", colab_server: "ready" }), "ready");
    assert.equal(colabServerState({ server: "ready" }), "ready");
  });

  test("getComputeUnits reports booting state and a100_80gb estimate accurately", async () => {
    const db = memoryDb();
    const env = { DB: db };
    await putComputeUnits({ env, request: jsonReq("PUT", { balance_cu: 90 }) });
    db.rows.set("boot", JSON.stringify({ host: "colab", stage: "loading", detail: "Loading model", at: new Date().toISOString() }));
    const res = await (await getComputeUnits({ env })).json();
    assert.equal(res.booting, true);
    assert.equal(res.estimates_hours.a100_80gb, 6);
  });
});
