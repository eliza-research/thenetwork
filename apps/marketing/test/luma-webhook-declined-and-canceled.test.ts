import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { buildLumaUpdateGuestStatusRequest } from "../../../packages/core/src/externalEvents.ts";
import { startMockServices, type MockServicesServer } from "../../../packages/mock-services/src/index.ts";
import { keyedContactHash } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";

const BASE_MS = Date.UTC(2026, 11, 12, 20, 0, 0);
const LUMA_SECRET = "test-luma-webhook-secret-32bytes-minimum";
const env = {
  NODE_ENV: "production",
  MARKETING_ENV: "prod",
  PLATFORM_HASH_KEY: "test-platform-hash-key-32bytes-min",
  MARKETING_API_TOKEN: "tok-admin-luma-1",
  LUMA_WEBHOOK_SECRET: LUMA_SECRET,
};

function signLumaProviderHeader(rawBody: string, tsSec: number, secret = LUMA_SECRET): string {
  const sig = createHmac("sha256", secret).update(`${tsSec}.${rawBody}`, "utf8").digest("hex");
  return `t=${tsSec},v1=${sig}`;
}

describe('spec/externalEventBridge.md, "Approve an external RSVP only for an eligible screened adult within the cap" via POST /api/webhooks/luma', () => {
  let mockServer: MockServicesServer;
  let server: Awaited<ReturnType<typeof createMarketingServer>>;
  let store: MemoryMarketingStore;
  const tsSec = Math.floor(BASE_MS / 1000);

  beforeAll(async () => {
    const clock = new SimClock(BASE_MS);
    mockServer = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 467, clock });
    store = new MemoryMarketingStore({ clock, hashKey: env.PLATFORM_HASH_KEY });
    server = await createMarketingServer({ store, clock, port: 0, env });
    await fetch(`${mockServer.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "wh-mkt-luma-decline-test",
        service: "luma",
        url: `${server.url}/api/webhooks/luma`,
        secret: LUMA_SECRET,
        events: ["guest.updated"],
      }),
    });
  });

  afterAll(async () => {
    await server.stop();
    await mockServer.stop();
  });

  async function postLuma(payload: Record<string, unknown>, secret = LUMA_SECRET) {
    const raw = JSON.stringify(payload);
    return fetch(`${server.url}/api/webhooks/luma`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-signature": signLumaProviderHeader(raw, tsSec, secret),
      },
      body: raw,
    });
  }

  test("rejects invalid Webhook-Signature with 401 and skips declined, refunded, and event.canceled webhooks while recording approved RSVPs", async () => {
    const campaign = await store.createCampaign({
      slug: "nyc-luma-decline-vs-approved",
      name: "NYC Luma Decline vs Approved",
      city: "nyc",
      appId: "friends",
      desireLane: "ideal_friends",
      monthlyBudgetCents: 50_000,
    });

    const badAuthRes = await postLuma(
      {
        id: "luma_wh_bad_sig",
        type: "guest.registered",
        data: { api_id: "gst_bad_1", event_api_id: "evt_nyc_1", campaignId: campaign.id, email: "bad.sig@example.com" },
      },
      "wrong-luma-webhook-secret-32bytes",
    );
    expect(badAuthRes.status).toBe(401);
    expect(await store.listAttributionEvents({ campaignId: campaign.id })).toHaveLength(0);

    const createdEv = (await (
      await fetch(`${mockServer.url}/events/luma/v1/events/create`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "NYC Rooftop Chess", city: "nyc" }),
      })
    ).json()) as { api_id: string };
    const declinedEmail = "declined.guest@example.com";
    const declinedHash = keyedContactHash("email", declinedEmail, env)!;
    const rsvpCreated = (await (
      await fetch(`${mockServer.url}/events/luma/v1/events/rsvp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event_api_id: createdEv.api_id, name: "Declined Guest", email: declinedEmail }),
      })
    ).json()) as { guest: { id: string } };

    const declineReq = buildLumaUpdateGuestStatusRequest(createdEv.api_id, rsvpCreated.guest.id, "declined", "luma-key", {
      env: { PLATFORM_ENV: "dev", LUMA_API_BASE_URL: `${mockServer.url}/events/luma` },
    });
    const declineRes = await fetch(declineReq.url, {
      method: declineReq.method,
      headers: declineReq.headers,
      body: JSON.stringify(declineReq.body),
    });
    expect(declineRes.status).toBe(200);
    expect(await store.getIntakeCandidateByHash(declinedHash)).toBeNull();
    expect(await store.listAttributionEvents({ campaignId: campaign.id })).toHaveLength(0);

    const refundedEmail = "refunded.guest@example.com";
    const refundedHash = keyedContactHash("email", refundedEmail, env)!;
    const refundedRes = await postLuma({
      id: "luma_wh_refunded_1",
      type: "guest.refunded",
      data: {
        api_id: "gst_refunded_1",
        event_api_id: createdEv.api_id,
        campaignId: campaign.id,
        email: refundedEmail,
      },
    });
    expect(refundedRes.status).toBe(200);
    expect(await store.getIntakeCandidateByHash(refundedHash)).toBeNull();
    expect(await store.listAttributionEvents({ campaignId: campaign.id })).toHaveLength(0);

    const canceledRes = await postLuma({
      id: "luma_wh_canceled_1",
      type: "event.canceled",
      data: {
        id: createdEv.api_id,
        api_id: createdEv.api_id,
        campaignId: campaign.id,
        city: "nyc",
      },
    });
    expect(canceledRes.status).toBe(200);
    expect(await store.listIntakeCandidates({ campaignId: campaign.id })).toHaveLength(0);
    expect(await store.listAttributionEvents({ campaignId: campaign.id })).toHaveLength(0);

    const adultEmail = "approved.builder@example.com";
    const adultHash = keyedContactHash("email", adultEmail, env)!;
    const adultRes = await postLuma({
      id: "luma_wh_approved_1",
      type: "guest.registered",
      data: {
        api_id: "gst_approved_1",
        event_api_id: createdEv.api_id,
        event_title: "NYC Rooftop Chess",
        city: "nyc",
        campaignId: campaign.id,
        email: adultEmail,
        approval_status: "approved",
        statedAge: 28,
        note: "Love classical chess endgames and neighborhood coffee meetups!",
      },
    });
    expect(adultRes.status).toBe(200);
    const adultBody = (await adultRes.json()) as { ok: boolean; intakeCandidateId?: string };
    expect(adultBody.ok).toBe(true);
    expect(adultBody.intakeCandidateId).toBeTruthy();
    expect(await store.listAttributionEvents({ campaignId: campaign.id })).toHaveLength(1);
    const adultCandidate = await store.getIntakeCandidateByHash(adultHash);
    expect(adultCandidate?.status).toBe("qualified");
  });
});
