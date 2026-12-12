// spec/marketingPolicy.md, "Cross-surface contact safety and cooldowns block minors, opt-outs, bans, quiet hours, and spam streaks"
// spec/marketingPolicy.md, "Only verified adults aged 18 through 120 may participate in paid marketing tasks"
import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { keyedContactHash } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";

const WEBHOOK_SECRET = "test-social-webhook-secret-32bytes-min";
const env = {
  NODE_ENV: "production",
  MARKETING_ENV: "prod",
  PLATFORM_HASH_KEY: "test-platform-hash-key-32bytes-min",
  MARKETING_API_TOKEN: "tok-admin-social-1",
  MARKETING_WEBHOOK_SECRET: WEBHOOK_SECRET,
};

function signHmac(body: string): string {
  return createHmac("sha256", WEBHOOK_SECRET).update(body, "utf8").digest("hex");
}

describe('spec/marketingPolicy.md, "Cross-surface contact safety and cooldowns block minors, opt-outs, bans, quiet hours, and spam streaks" via social webhooks', () => {
  let server: Awaited<ReturnType<typeof createMarketingServer>>;
  let store: MemoryMarketingStore;

  beforeAll(async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 12, 19, 0, 0));
    store = new MemoryMarketingStore({ clock, hashKey: env.PLATFORM_HASH_KEY });
    server = await createMarketingServer({ store, clock, port: 0, env });
  });

  afterAll(async () => {
    await server.stop();
  });

  async function postSocial(platform: string, payload: Record<string, unknown>) {
    const raw = JSON.stringify(payload);
    return fetch(`${server.url}/api/webhooks/social/${platform}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-webhook-signature": signHmac(raw),
      },
      body: raw,
    });
  }

  test("LinkedIn connection.declined and invitation.declined webhooks suppress the contact and cancel queued outreach", async () => {
    const campaign = await store.createCampaign({
      slug: "nyc-linkedin-decline-safety",
      name: "NYC LinkedIn Decline Safety",
      city: "nyc",
      appId: "ntwrk",
      desireLane: "ideal_friends",
      monthlyBudgetCents: 50_000,
    });
    const agent = await store.upsertAgent({
      personaId: "operator",
      displayName: "Operator",
      appId: "ntwrk",
      provider: "surplus",
      authMode: "api",
    });
    const janeHash = keyedContactHash("handle", "linkedin:jane-founder", env)!;
    const jane = await store.upsertHuman({
      handleOrEmailHmac: janeHash,
      displayLabel: "Jane Founder",
      channel: "linkedin",
      role: "applicant",
      city: "nyc",
    });
    const queuedMsg = await store.createOutreachMessage({
      campaignId: campaign.id,
      agentId: agent.id,
      humanId: jane.id,
      channel: "linkedin",
      tier: 1,
      bodySummary: "Would love to invite you to our NYC salon.",
      leakCheckPass: true,
      desiredStatus: "queued",
      dailyOutreachCap: 25,
    });

    const res = await postSocial("linkedin", {
      eventType: "connection.declined",
      senderHandle: "jane-founder",
      campaignId: campaign.id,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; isStop: boolean };
    expect(body.ok).toBe(true);
    expect(body.isStop).toBe(true);

    const record = await store.isContactSuppressed(janeHash);
    expect(record).not.toBeNull();
    expect(record?.reason).toBe("social_connection_declined");
    expect((await store.getOutreachMessage(queuedMsg.id))?.status).toBe("blocked_stop");

    const invRes = await postSocial("linkedin", {
      eventType: "invitation.declined",
      senderHandle: "alex-partner",
      campaignId: campaign.id,
    });
    expect(invRes.status).toBe(200);
    expect(((await invRes.json()) as { isStop: boolean }).isStop).toBe(true);
    const alexHash = keyedContactHash("handle", "linkedin:alex-partner", env)!;
    expect(await store.isContactSuppressed(alexHash)).toMatchObject({
      reason: "social_connection_declined",
    });
  });

  test("blocked social webhook carrying STOP text suppresses the sender while bare unmatched stays unsuppressed", async () => {
    const blockedRes = await postSocial("x", {
      eventType: "blocked",
      from_handle: "@blocked_stopper",
      text: "STOP messaging me",
    });
    expect(blockedRes.status).toBe(200);
    expect(((await blockedRes.json()) as { isStop: boolean }).isStop).toBe(true);
    const blockedHash = keyedContactHash("handle", "x:blocked_stopper", env)!;
    expect(await store.isContactSuppressed(blockedHash)).not.toBeNull();

    const unmatchedRes = await postSocial("hinge", {
      eventType: "unmatched",
      from_handle: "quiet_unmatch_profile",
      text: "",
    });
    expect(unmatchedRes.status).toBe(200);
    const unmatchedJson = (await unmatchedRes.json()) as {
      isStop: boolean;
      hostileOutcome?: string;
    };
    expect(unmatchedJson.isStop).toBe(false);
    expect(unmatchedJson.hostileOutcome).toBe("unmatched");
    const unmatchedHash = keyedContactHash("handle", "hinge:quiet_unmatch_profile", env)!;
    expect(await store.isContactSuppressed(unmatchedHash)).toBeNull();
  });

  test("spam_report social webhook with underage disclosure records permanent minor suppression and teen_violation", async () => {
    const safetyBefore = await server.analytics.getSafetyViolationCount();
    const res = await postSocial("x", {
      eventType: "spam_report",
      from_handle: "@teen_spam_reporter",
      text: "I am 15 years old, stop messaging me!",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      isStop: boolean;
      isMinor?: boolean;
      isSpamReport?: boolean;
    };
    expect(body).toMatchObject({
      ok: true,
      isStop: true,
      isMinor: true,
      isSpamReport: true,
    });

    const teenHash = keyedContactHash("handle", "x:teen_spam_reporter", env)!;
    const record = await store.isContactSuppressed(teenHash);
    expect(record).not.toBeNull();
    expect(record?.isMinor).toBe(true);
    expect(await store.deleteContactSuppression(teenHash)).toEqual({
      deleted: false,
      refusedMinor: true,
    });
    expect(await server.analytics.getSafetyViolationCount()).toBeGreaterThan(safetyBefore);
  });
});
