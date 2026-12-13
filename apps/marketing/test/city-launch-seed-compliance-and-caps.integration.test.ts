import { describe, expect, onTestFinished, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { dropDb, migratedDb, pgAvailable } from "../../../packages/platform/test/pg.ts";
import { requireCityPack } from "../src/city-registry.ts";
import { keyedContactHash } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore, PgMarketingStore, type MarketingStore } from "../src/store.ts";

function extractEmail(raw: string): string {
  const match = /[^\s@,;()<>]+@[^\s@,;()<>]+\.[^\s@,;()<>]+/.exec(raw);
  if (!match?.[0]) throw new Error(`Expected email in ${raw}`);
  return match[0].toLowerCase();
}

function mustEmailHash(email: string, env: Record<string, string | undefined>): string {
  const digest = keyedContactHash("email", email, env);
  if (!digest) throw new Error(`Expected keyedContactHash for ${email}`);
  return digest;
}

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

describe("spec/marketingPolicy.md — city launch seeding: organic video FTC flag fidelity, agency email HMAC STOP safety, and custom task budget caps", () => {
  test("POST /api/seed/:city persists organic starter videos with sponsored=false so UI lint and stage transitions do not fail false FTC checks", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T18:00:00.000Z"));
    const hashKey = "city-seed-video-ftc-key-0123456789ab";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "test",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
    };
    const store = await makeStore("city_seed_video_ftc", clock, hashKey);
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

    const seedRes = await fetch(`${srv.url}/api/seed/nyc`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(seedRes.status).toBe(200);
    const seedJson = (await seedRes.json()) as {
      videoAssets: Array<{ id: string; sponsored: boolean }>;
    };
    expect(seedJson.videoAssets.length).toBeGreaterThan(1);

    const organicVideoId = seedJson.videoAssets[1].id;
    const storedVideo = await store.getVideoAsset(organicVideoId);
    expect(storedVideo?.sponsored).toBe(false);
    expect(storedVideo?.ftcDisclosed).toBe(false);

    const lintRes = await fetch(`${srv.url}/api/videos/lint`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: organicVideoId,
        title: storedVideo?.title ?? "",
        hookText: storedVideo?.hook ?? "",
        dialogue: storedVideo?.script ?? "",
        sponsored: storedVideo?.sponsored ?? true,
        ftcDisclosureText: storedVideo?.ftcDisclosed ? "#Ad" : null,
      }),
    });
    expect(lintRes.status).toBe(200);
    const lintJson = (await lintRes.json()) as { lint: { pass: boolean; errors: unknown[] } };
    expect(lintJson.lint.pass).toBe(true);
    expect(lintJson.lint.errors).toEqual([]);

    const stageRes = await fetch(`${srv.url}/api/videos/${organicVideoId}/stage`, {
      method: "POST",
      headers,
      body: JSON.stringify({ stage: "voice_render" }),
    });
    expect(stageRes.status).toBe(200);
    const stageJson = (await stageRes.json()) as {
      asset: { stage: string };
    };
    expect(stageJson.asset.stage).toBe("voice_render");
  });

  test("POST /api/seed/:city keys agency HumanPartners by canonical email HMAC and preserves prior STOP suppressions", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T18:30:00.000Z"));
    const hashKey = "city-seed-agency-hmac-key-0123456789";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "test",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
    };
    const store = await makeStore("city_seed_agency_hmac", clock, hashKey);
    const nycPack = requireCityPack("nyc");
    const agenciesWithEmail = nycPack.vendors.vettedAgencies.filter((a) =>
      /[^\s@,;()<>]+@[^\s@,;()<>]+\.[^\s@,;()<>]+/.test(a.contactEmailOrIntake),
    );
    expect(agenciesWithEmail.length).toBeGreaterThanOrEqual(2);

    const agency1Email = extractEmail(agenciesWithEmail[0].contactEmailOrIntake);
    const agency1Hash = mustEmailHash(agency1Email, env);
    await store.recordContactSuppression({
      contactHash: agency1Hash,
      reason: "agency_opt_out",
      sourceChannel: "postmark_inbound",
      isMinor: false,
    });

    const agency2Email = extractEmail(agenciesWithEmail[1].contactEmailOrIntake);
    const agency2Hash = mustEmailHash(agency2Email, env);
    const preExistingUnstopped = await store.upsertHuman({
      handleOrEmailHmac: agency2Hash,
      contactEmail: agency2Email,
      displayLabel: "Pre-Seeded Unstopped Agency",
      channel: "email",
      role: "agency",
      city: "nyc",
    });
    await store.recordContactSuppression({
      contactHash: agency2Hash,
      reason: "inbound_unsubscribe",
      sourceChannel: "postmark_inbound",
      isMinor: false,
    });

    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
    });
    onTestFinished(() => srv.stop());

    const seedRes = await fetch(`${srv.url}/api/seed/nyc`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${srv.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(seedRes.status).toBe(200);

    const lookedUp1 = await store.getHumanByHmac(agency1Hash);
    expect(lookedUp1).not.toBeNull();
    expect(lookedUp1?.stopped).toBe(true);
    expect(lookedUp1?.stopReason).toBe("agency_opt_out");
    const sup1 = await store.isContactSuppressed(agency1Hash);
    expect(sup1?.sourceChannel).toBe("postmark_inbound");

    const lookedUp2 = await store.getHumanByHmac(agency2Hash);
    expect(lookedUp2?.id).toBe(preExistingUnstopped.id);
    expect(lookedUp2?.stopped).toBe(true);
    expect(lookedUp2?.stopReason).toBe("inbound_unsubscribe");
    const sup2 = await store.isContactSuppressed(agency2Hash);
    expect(sup2?.sourceChannel).toBe("postmark_inbound");

    const allHumans = await store.listHumans({ city: "nyc", limit: 100 });
    const agency2Rows = allHumans.filter((h) => h.contactEmail === agency2Email);
    expect(agency2Rows).toHaveLength(1);
    expect(agency2Rows[0]?.stopped).toBe(true);
  });

  test("POST /api/seed/:city clamps paid starter task amounts within custom campaign maxTaskCents, dailyCapCents, and monthlyBudgetCents", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-13T19:00:00.000Z"));
    const hashKey = "city-seed-budget-cap-key-0123456789a";
    const env: Record<string, string | undefined> = {
      NODE_ENV: "test",
      MARKETING_ENV: "test",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
    };
    const store = await makeStore("city_seed_budget_caps", clock, hashKey);
    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
    });
    onTestFinished(() => srv.stop());

    const seedRes = await fetch(`${srv.url}/api/seed/austin`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${srv.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        monthlyBudgetCents: 60_000,
        dailyCapCents: 15_000,
        maxTaskCents: 10_000,
        riskDial: "balanced",
        billingArmed: true,
      }),
    });
    expect(seedRes.status).toBe(200);
    const seedJson = (await seedRes.json()) as {
      campaign: { id: string; maxTaskCents: number };
    };
    const campaignId = seedJson.campaign.id;
    expect(seedJson.campaign.maxTaskCents).toBe(10_000);

    const tasks = await store.listTasks({ campaignId, limit: 50 });
    const paidTasks = tasks.filter((t) => t.amountCents > 0);
    expect(paidTasks.length).toBeGreaterThan(0);
    for (const task of paidTasks) {
      expect(task.amountCents).toBeLessThanOrEqual(10_000);
    }

    const printTask = paidTasks.find((t) => t.id === "task-austin-print-batch-001");
    expect(printTask).toBeDefined();
    if (!printTask) throw new Error("Expected task-austin-print-batch-001");
    const spendAuth = await store.authorizeSpend({
      campaignId,
      taskId: printTask.id,
      adapterId: "lob",
      amountCents: printTask.amountCents,
      tier: printTask.tier,
      entryType: "reserve",
      useSlopCash: false,
      idempotencyKey: "seed-austin-print-spend-check",
    });
    expect(spendAuth.entry.amountCents).toBe(printTask.amountCents);
    expect(spendAuth.campaign.reservedCents).toBe(printTask.amountCents);
  });
});
