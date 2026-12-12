import { createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { dropDb, migratedDb, pgAvailable } from "../../../packages/platform/test/pg.ts";
import { createPaidAdapterRegistry } from "../src/adapters/paid.ts";
import { keyedContactHash } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { PgMarketingStore } from "../src/store.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") throw new Error("Postgres required");

function signWebhookHmac(secret: string, body: string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

describe.skipIf(!pgAvailable)("VIP outreach lifecycle and cross-channel suppression gates (HTTP + Postgres 16)", () => {
  test("blocks follow-ups and cold sends to declined, replied, or onboarded VIPs without regressing status to invited", async ({
    onTestFinished,
  }) => {
    const startMs = Date.UTC(2026, 11, 7, 18, 0, 0);
    const clock = new SimClock(startMs);
    const hashKey = "vip-lifecycle-gate-hash-key-0123456789abcdef";
    const webhookSecret = "vip-lifecycle-webhook-secret-0123456789abcd";
    const token = "vip-lifecycle-operator-token-0123456789abcd";
    const env = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      MARKETING_LIVE_SEND: "1",
      MARKETING_LIVE_BILLING: "1",
      RESEND_API_KEY: "re_vip_lifecycle_test_key",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
      MARKETING_WEBHOOK_SECRET: webhookSecret,
      MARKETING_UNSUBSCRIBE_SECRET: "vip-lifecycle-unsub-secret-0123456789",
    };

    const dbUrl = await migratedDb("vip_lifecycle_suppression_1");
    onTestFinished(() => dropDb(dbUrl));
    const store = new PgMarketingStore(dbUrl, { clock, hashKey });
    onTestFinished(() => store.close());

    let resendCalls = 0;
    const paidAdapters = createPaidAdapterRegistry({
      env,
      clock,
      store,
      fetchFn: () => {
        resendCalls += 1;
        return Promise.resolve(
          new Response(JSON.stringify({ id: `re_vip_${resendCalls}` }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      },
    });

    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token,
      paidAdapters,
      env,
    });
    onTestFinished(() => srv.stop());

    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    const campaign = await store.createCampaign({
      slug: "nyc-vip-lifecycle",
      name: "NYC VIP Lifecycle",
      city: "nyc",
      appId: "ntwrk",
      desireLane: "cofounder_venture",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    await store.upsertAgent({
      personaId: "operator",
      displayName: "Sloane",
      appId: "ntwrk",
      provider: "surplus",
      authMode: "api",
    });

    const validDraft =
      "Hi there,\n\nRead your distributed consensus paper and thought you would enjoy the conversation in New York City.\n\nHosting a quiet 6-seat off-the-record operator dinner next Thu in SoHo. Strictly no pitching and no investors.\n\n— Sloane\n\nReply STOP to opt out.";

    const onboardedVip = await store.createVipProspect({
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "cofounder_venture",
      name: "Elena Rostova",
      archetype: "startup_founder",
      publicSource: "sec_form_d",
      prestigeScore: 91,
      contactEmail: "elena@rostova.test",
      inviteDraft: validDraft,
      status: "onboarded",
    });
    const repliedVip = await store.createVipProspect({
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "cofounder_venture",
      name: "Marcus Vance",
      archetype: "startup_founder",
      publicSource: "sec_form_d",
      prestigeScore: 89,
      contactEmail: "marcus@vance.test",
      inviteDraft: validDraft,
      status: "replied",
    });
    const declinedVip = await store.createVipProspect({
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "cofounder_venture",
      name: "Priya Nair",
      archetype: "startup_founder",
      publicSource: "sec_form_d",
      prestigeScore: 88,
      contactEmail: "priya@nair.test",
      inviteDraft: validDraft,
      status: "declined",
    });

    clock.advance(16 * 86_400_000);

    for (const [vip, expectedStatus] of [
      [onboardedVip, "onboarded"],
      [repliedVip, "replied"],
      [declinedVip, "declined"],
    ] as const) {
      const followRes = await fetch(`${srv.url}/api/vips/${vip.id}/follow-up`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ senderName: "Sloane", send: true }),
      });
      expect(followRes.status).toBe(400);

      const sendRes = await fetch(`${srv.url}/api/vips/${vip.id}/send`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ mode: "send" }),
      });
      expect(sendRes.status).toBe(403);

      const reloaded = await store.getVipProspect(vip.id);
      expect(reloaded?.status).toBe(expectedStatus);
    }

    expect(resendCalls).toBe(0);
  });

  test("blocks VIP outreach when sourceUrl social handle opted out via STOP webhook or HumanPartner is stopped/minor", async ({
    onTestFinished,
  }) => {
    const clock = new SimClock(Date.UTC(2026, 11, 7, 18, 0, 0));
    const hashKey = "vip-suppression-gate-hash-key-0123456789abcd";
    const webhookSecret = "vip-suppression-webhook-secret-0123456789ab";
    const token = "vip-suppression-operator-token-0123456789ab";
    const env = {
      NODE_ENV: "test",
      MARKETING_ENV: "dev",
      MARKETING_LIVE_SEND: "1",
      MARKETING_LIVE_BILLING: "1",
      RESEND_API_KEY: "re_vip_suppression_test_key",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_HASH_KEY: hashKey,
      MARKETING_WEBHOOK_SECRET: webhookSecret,
      MARKETING_UNSUBSCRIBE_SECRET: "vip-suppression-unsub-secret-01234567",
    };

    const dbUrl = await migratedDb("vip_lifecycle_suppression_2");
    onTestFinished(() => dropDb(dbUrl));
    const store = new PgMarketingStore(dbUrl, { clock, hashKey });
    onTestFinished(() => store.close());

    let resendCalls = 0;
    const paidAdapters = createPaidAdapterRegistry({
      env,
      clock,
      store,
      fetchFn: () => {
        resendCalls += 1;
        return Promise.resolve(
          new Response(JSON.stringify({ id: `re_vip_sup_${resendCalls}` }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      },
    });

    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token,
      paidAdapters,
      env,
    });
    onTestFinished(() => srv.stop());

    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    const campaign = await store.createCampaign({
      slug: "nyc-vip-suppression",
      name: "NYC VIP Suppression",
      city: "nyc",
      appId: "ntwrk",
      desireLane: "cofounder_venture",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 20_000,
      maxTaskCents: 10_000,
      status: "active",
      riskDial: "balanced",
      billingArmed: true,
    });
    await store.upsertAgent({
      personaId: "operator",
      displayName: "Sloane",
      appId: "ntwrk",
      provider: "surplus",
      authMode: "api",
    });

    const validDraft =
      "Hi Maya,\n\nRead your storage engine latency post and thought you would enjoy the conversation in New York City.\n\nHosting a quiet 6-seat off-the-record operator dinner next Thu in SoHo. Strictly no pitching and no investors.\n\n— Sloane\n\nReply STOP to opt out.";

    const socialStopBody = JSON.stringify({
      senderHandle: "@maya_chen",
      text: "STOP",
    });
    const socialStopRes = await fetch(`${srv.url}/api/webhooks/social/x`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-webhook-signature": signWebhookHmac(webhookSecret, socialStopBody),
      },
      body: socialStopBody,
    });
    expect(socialStopRes.status).toBe(200);

    const socialStoppedVip = await store.createVipProspect({
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "cofounder_venture",
      name: "Maya Chen",
      archetype: "startup_founder",
      publicSource: "yc",
      sourceUrl: "https://x.com/maya_chen",
      prestigeScore: 86,
      contactEmail: "maya@chenlabs.test",
      inviteDraft: validDraft,
      status: "scored",
    });

    const sendSocialStopped = await fetch(`${srv.url}/api/vips/${socialStoppedVip.id}/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ mode: "send" }),
    });
    expect(sendSocialStopped.status).toBe(403);
    expect((await store.getVipProspect(socialStoppedVip.id))?.status).toBe("scored");

    const minorEmail = "teen-researcher@lab.test";
    const minorHash = keyedContactHash("email", minorEmail, env)!;
    const minorHuman = await store.upsertHuman({
      handleOrEmailHmac: minorHash,
      displayLabel: "Alex Minor",
      channel: "email",
      role: "vip",
      city: "nyc",
      contactEmail: minorEmail,
    });
    await store.recordHumanAge(minorHuman.id, 16);

    const minorVip = await store.createVipProspect({
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "cofounder_venture",
      name: "Alex Minor",
      archetype: "ai_biotech_researcher",
      publicSource: "arxiv",
      prestigeScore: 84,
      contactEmail: minorEmail,
      inviteDraft: validDraft,
      status: "scored",
    });

    const sendMinor = await fetch(`${srv.url}/api/vips/${minorVip.id}/send`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ mode: "send" }),
    });
    expect(sendMinor.status).toBe(403);
    expect((await store.getVipProspect(minorVip.id))?.status).toBe("scored");
    expect(resendCalls).toBe(0);
  });
});
