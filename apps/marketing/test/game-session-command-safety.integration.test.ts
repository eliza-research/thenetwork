import { describe, expect, onTestFinished, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { dropDb, migratedDb, pgAvailable } from "../../../packages/platform/test/pg.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore, PgMarketingStore, type MarketingStore } from "../src/store.ts";

async function makeStore(
  prefix: string,
  clock: SimClock,
  hashKey: string,
): Promise<MarketingStore> {
  if (pgAvailable) {
    const dbUrl = await migratedDb(prefix);
    onTestFinished(() => dropDb(dbUrl));
    const pgStore = new PgMarketingStore(dbUrl, { clock, hashKey });
    onTestFinished(() => pgStore.close());
    return pgStore;
  }
  return new MemoryMarketingStore({ clock, hashKey });
}

describe("spec/marketingPolicy.md — POST /api/sim/command fail-closed chaos validation, fanned-out clear_chaos, set_speed playback timer, and budget/bandit guards", () => {
  test("POST /api/sim/command rejects malformed trigger_chaos direct rules and unknown faultKind with 400 instead of throwing 500 or poisoning bandit arm reachMultiplier with NaN", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T20:00:00.000Z"));
    const hashKey = "sim-chaos-validation-key-0123456789a";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      PLATFORM_ENV: "dev",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
    };
    const store = await makeStore("sim_cmd_chaos_val", clock, hashKey);
    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
    });
    onTestFinished(() => srv.stop());

    const headers = {
      Authorization: `Bearer ${srv.token}`,
      "Content-Type": "application/json",
    };

    const missingFaultRes = await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "trigger_chaos",
        rule: { id: "missing-fault", service: "x" },
      }),
    });
    expect(missingFaultRes.status).toBe(400);
    const missingFaultJson = (await missingFaultRes.json()) as { ok: boolean; reason?: string };
    expect(missingFaultJson.ok).toBe(false);

    const badShadowbanRes = await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "trigger_chaos",
        rule: {
          id: "nan-shadowban",
          service: "tiktok",
          probability: 1,
          enabled: true,
          fault: { kind: "shadowban_wave" },
        },
      }),
    });
    expect(badShadowbanRes.status).toBe(400);

    const unknownFaultKindRes = await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "trigger_chaos",
        service: "x",
        faultKind: "nonexistent_fault_mode",
      }),
    });
    expect(unknownFaultKindRes.status).toBe(400);

    for (const invalidChaosPayload of [
      {
        type: "trigger_chaos",
        rule: { id: "bad-svc", service: 42, fault: { kind: "tcp_drop" } },
      },
      {
        type: "trigger_chaos",
        rule: { id: "blank-svc", service: "   ", fault: { kind: "tcp_drop" } },
      },
      {
        type: "trigger_chaos",
        rule: { id: "bad-path-type", service: "x", pathPattern: 99, fault: { kind: "tcp_drop" } },
      },
      {
        type: "trigger_chaos",
        rule: { id: "blank-path", service: "x", pathPattern: "   ", fault: { kind: "tcp_drop" } },
      },
      {
        type: "trigger_chaos",
        rule: { id: "bad-starts", service: "x", startsAtSimMs: "100", fault: { kind: "tcp_drop" } },
      },
      {
        type: "trigger_chaos",
        rule: { id: "bad-expires", service: "x", expiresAtSimMs: -1, fault: { kind: "tcp_drop" } },
      },
      {
        type: "trigger_chaos",
        rule: {
          id: "inverted-window",
          service: "x",
          startsAtSimMs: 5_000,
          expiresAtSimMs: 1_000,
          fault: { kind: "tcp_drop" },
        },
      },
      {
        type: "trigger_chaos",
        rule: {
          id: "blank-shadowban-acct",
          service: "x",
          fault: { kind: "shadowban_wave", reachMultiplier: 0.4, accounts: ["   "] },
        },
      },
      {
        type: "trigger_chaos",
        id: "blank-services-array",
        services: ["  "],
        faultKind: "tcp_drop",
      },
      {
        type: "trigger_chaos",
        id: "mixed-bad-services",
        services: ["x", 42],
        faultKind: "tcp_drop",
      },
      {
        type: "trigger_chaos",
        id: "non-array-services",
        services: "x",
        faultKind: "tcp_drop",
      },
      {
        type: "trigger_chaos",
        id: "non-string-shorthand-service",
        service: 42,
        faultKind: "tcp_drop",
      },
      {
        type: "trigger_chaos",
        id: "blank-shorthand-service",
        service: "   ",
        faultKind: "tcp_drop",
      },
    ]) {
      const badRes = await fetch(`${srv.url}/api/sim/command`, {
        method: "POST",
        headers,
        body: JSON.stringify(invalidChaosPayload),
      });
      expect(badRes.status).toBe(400);
      const badJson = (await badRes.json()) as {
        ok: boolean;
        state: { snapshot: { activeChaos: Array<{ id: string; service: string }> } };
      };
      expect(badJson.ok).toBe(false);
      expect(badJson.state.snapshot.activeChaos).toEqual([]);
    }

    const stepRes = await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "step", step: "+1h" }),
    });
    expect(stepRes.status).toBe(200);
    const stepJson = (await stepRes.json()) as {
      ok: boolean;
      state: { arms: Array<{ id: string; reachMultiplier: number; impressions: number }> };
    };
    for (const arm of stepJson.state.arms) {
      expect(Number.isFinite(arm.reachMultiplier)).toBe(true);
      expect(Number.isFinite(arm.impressions)).toBe(true);
    }
  });

  test("POST /api/sim/command clear_chaos clears fanned-out multi-service rules by base id and rejects blank or non-string ids without wiping all active rules", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T20:15:00.000Z"));
    const hashKey = "sim-chaos-clear-fanout-key-012345678";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      PLATFORM_ENV: "dev",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
    };
    const store = await makeStore("sim_cmd_chaos_clear", clock, hashKey);
    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
    });
    onTestFinished(() => srv.stop());

    const headers = {
      Authorization: `Bearer ${srv.token}`,
      "Content-Type": "application/json",
    };

    const injectFanout = await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "trigger_chaos",
        id: "rate_limit_spike",
        services: ["x", "instagram", "tiktok"],
        probability: 0.7,
        faultKind: "rate_limit_spike",
      }),
    });
    expect(injectFanout.status).toBe(200);

    const injectKeep = await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "trigger_chaos",
        id: "keep_blooio_rule",
        service: "blooio",
        probability: 1,
        faultKind: "blooio_safety",
      }),
    });
    expect(injectKeep.status).toBe(200);

    const injectSamePrefixIndependent = await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "trigger_chaos",
        id: "rate_limit_spike-extra",
        service: "resend",
        probability: 1,
        faultKind: "http_error",
      }),
    });
    expect(injectSamePrefixIndependent.status).toBe(200);

    const blankClear = await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "clear_chaos", id: "   " }),
    });
    expect(blankClear.status).toBe(400);
    const afterBlank = (await blankClear.json()) as {
      ok: boolean;
      state: { snapshot: { activeChaos: Array<{ id: string }> } };
    };
    expect(afterBlank.ok).toBe(false);
    expect(afterBlank.state.snapshot.activeChaos.map((c) => c.id)).toEqual(
      expect.arrayContaining([
        "rate_limit_spike-x",
        "rate_limit_spike-instagram",
        "rate_limit_spike-tiktok",
        "keep_blooio_rule",
        "rate_limit_spike-extra",
      ]),
    );

    const clearBaseRes = await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "clear_chaos", id: "rate_limit_spike" }),
    });
    expect(clearBaseRes.status).toBe(200);
    const clearedJson = (await clearBaseRes.json()) as {
      ok: boolean;
      state: { snapshot: { activeChaos: Array<{ id: string }> } };
    };
    expect(clearedJson.ok).toBe(true);
    expect(clearedJson.state.snapshot.activeChaos.map((c) => c.id).sort()).toEqual([
      "keep_blooio_rule",
      "rate_limit_spike-extra",
    ]);
  });

  test("POST /api/sim/command set_speed to a non-paused preset starts the background playTimer so simTimeMs advances when snapshot reports playing=true", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T20:30:00.000Z"));
    const hashKey = "sim-set-speed-timer-key-0123456789ab";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      PLATFORM_ENV: "dev",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
    };
    const store = await makeStore("sim_cmd_set_speed", clock, hashKey);
    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
    });
    onTestFinished(() => srv.stop());

    const headers = {
      Authorization: `Bearer ${srv.token}`,
      "Content-Type": "application/json",
    };

    const speedRes = await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "set_speed", speed: "60x" }),
    });
    expect(speedRes.status).toBe(200);
    const speedJson = (await speedRes.json()) as {
      ok: boolean;
      state: { snapshot: { playing: boolean; paused: boolean; simTimeMs: number } };
    };
    expect(speedJson.ok).toBe(true);
    expect(speedJson.state.snapshot.playing).toBe(true);
    expect(speedJson.state.snapshot.paused).toBe(false);
    const initialSimTimeMs = speedJson.state.snapshot.simTimeMs;

    await new Promise((resolve) => setTimeout(resolve, 1_350));

    const stateRes = await fetch(`${srv.url}/api/sim/state`, { headers });
    expect(stateRes.status).toBe(200);
    const afterJson = (await stateRes.json()) as {
      snapshot: { simTimeMs: number };
    };
    await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "pause" }),
    });
    expect(afterJson.snapshot.simTimeMs).toBeGreaterThan(initialSimTimeMs);
  });

  test("POST /api/sim/command fails closed on invalid set_llm_budget and tweak_bandit_arm payloads instead of returning 200 or accepting Infinity caps", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T20:45:00.000Z"));
    const hashKey = "sim-budget-bandit-guard-key-01234567";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      PLATFORM_ENV: "dev",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
    };
    const store = await makeStore("sim_cmd_budget_bandit", clock, hashKey);
    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
    });
    onTestFinished(() => srv.stop());

    const headers = {
      Authorization: `Bearer ${srv.token}`,
      "Content-Type": "application/json",
    };

    const negBudgetRes = await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "set_llm_budget", maxCostUsd: -0.25 }),
    });
    expect(negBudgetRes.status).toBe(400);

    const strBudgetRes = await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "set_llm_budget", maxCostUsd: "0" }),
    });
    expect(strBudgetRes.status).toBe(400);

    const emptyBudgetRes = await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "set_llm_budget" }),
    });
    expect(emptyBudgetRes.status).toBe(400);

    const infArmRes = await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: '{"type":"tweak_bandit_arm","armId":"paid_meta","dailyCapCents":1e309,"weightOverride":1e309}',
    });
    expect(infArmRes.status).toBe(400);

    const strPausedRes = await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "tweak_bandit_arm", armId: "paid_meta", paused: "true" }),
    });
    expect(strPausedRes.status).toBe(400);

    const fracCapRes = await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "tweak_bandit_arm", armId: "paid_meta", dailyCapCents: 12.5 }),
    });
    expect(fracCapRes.status).toBe(400);

    const validBudgetRes = await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "set_llm_budget", maxCostUsd: 0.12, maxRequests: 10 }),
    });
    expect(validBudgetRes.status).toBe(200);

    const validArmRes = await fetch(`${srv.url}/api/sim/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "tweak_bandit_arm",
        armId: "paid_meta",
        paused: true,
        weightOverride: 0.5,
        dailyCapCents: 1_200,
      }),
    });
    expect(validArmRes.status).toBe(200);
    const validArmJson = (await validArmRes.json()) as {
      ok: boolean;
      state: {
        snapshot: { llmBudget: { limitUsd: number } };
        arms: Array<{ id: string; paused: boolean; weightOverride?: number; dailyCapCents: number }>;
      };
    };
    expect(validArmJson.state.snapshot.llmBudget.limitUsd).toBe(0.12);
    const paidMeta = validArmJson.state.arms.find((a) => a.id === "paid_meta");
    expect(paidMeta).toMatchObject({
      paused: true,
      weightOverride: 0.5,
      dailyCapCents: 1_200,
    });
  });
});
