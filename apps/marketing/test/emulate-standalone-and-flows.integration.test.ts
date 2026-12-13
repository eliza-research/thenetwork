import { createHash, createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { MarketingComplianceRuntime } from "../src/compliance-runtime.ts";
import { DeviceBridge } from "../src/devices/bridge.ts";
import type { FiatPayoutClaim, FiatRail } from "../src/fiat-payout.ts";
import {
  createEmulatedFiatDestinations,
  createEmulatedFiatPayoutTransport,
  createMarketingServer,
  seedNycLaunch,
} from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";

function signHmacHex(secret: string, rawBody: string): string {
  return createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

function signTwilioForm(authToken: string, url: string, params: Record<string, string>): string {
  const data =
    url +
    Object.keys(params)
      .sort()
      .map((k) => `${k}${params[k] ?? ""}`)
      .join("");
  return createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

describe("Marketing standalone emulate mode, control plane, and inbound/outbound flow regressions", () => {
  let server: Awaited<ReturnType<typeof createMarketingServer>>;
  let store: MemoryMarketingStore;
  let clock: SimClock;
  let campaignId: string;
  let authHeaders: Record<string, string>;

  const webhookSecret = "emulate-test-webhook-secret-32bytes";
  const twilioToken = "emulate-test-twilio-auth-token-32b";

  beforeAll(async () => {
    clock = new SimClock(Date.parse("2026-12-04T18:00:00Z"));
    store = new MemoryMarketingStore({ clock, hashKey: "emulate-test-hash-key-32bytes" });
    const seeded = await seedNycLaunch(store, { MARKETING_EMULATE: "1" });
    campaignId = seeded.campaign.id;
    await store.setRiskDial(campaignId, "balanced", true);

    server = await createMarketingServer({
      store,
      clock,
      hostname: "127.0.0.1",
      port: 0,
      emulate: true,
      env: {
        MARKETING_EMULATE: "1",
        MARKETING_WEBHOOK_SECRET: webhookSecret,
        TWILIO_AUTH_TOKEN: twilioToken,
      },
    });
    authHeaders = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };
  });

  afterAll(async () => {
    await server.stop();
  });

  function payoutClaim(rail: FiatRail): FiatPayoutClaim {
    const destination = createEmulatedFiatDestinations()({ workerId: "creator", rail });
    if (!destination) throw new Error("Missing emulated payout destination");
    return {
      ...destination,
      taskId: `task-${rail}`,
      proofId: `proof-${rail}`,
      amountCents: 1_500,
      currency: "usd",
      correlation: `fiat-task:${rail}`,
    };
  }

  test.each(["fiat_tremendous", "fiat_stripe"] as const)(
    "LT-MKT-19 emulated %s readback reflects cancellation or reversal (spec/marketingPolicy.md)",
    async (rail) => {
      const base = server.mockBaseUrl;
      if (!base) throw new Error("Missing embedded payout service");
      const claim = payoutClaim(rail);
      const transport = createEmulatedFiatPayoutTransport(base);
      const receipt = await transport.dispatch(claim);
      if (receipt.kind !== "settled") throw new Error("Expected the initial payout to settle");
      expect(await transport.lookup(claim)).toEqual(receipt);
      expect(await createEmulatedFiatPayoutTransport(base).lookup(claim)).toEqual(receipt);

      const ref = encodeURIComponent(receipt.externalRef);
      const cancellation = rail === "fiat_tremendous"
        ? await fetch(`${base}/ops/tremendous/api/v2/orders/${ref}/cancel`, { method: "POST" })
        : await fetch(`${base}/ops/stripe/v1/transfers/${ref}/reversals`, {
            method: "POST",
            headers: { authorization: "Bearer sk_test_emulated" },
            body: new URLSearchParams({ amount: String(claim.amountCents) }),
          });
      expect(cancellation.ok).toBe(true);
      expect(await transport.lookup(claim)).toEqual({ kind: "unknown" });
      expect(await transport.dispatch(claim)).toEqual({ kind: "unknown" });
      const restarted = createEmulatedFiatPayoutTransport(base);
      expect(await restarted.lookup(claim)).toEqual({ kind: "unknown" });
      if (rail === "fiat_tremendous") expect((await restarted.dispatch(claim)).kind).toBe("no_effect");
    },
  );

  test("LT-MKT-19 emulated Tremendous rejects a failed order with an ID", async () => {
    const base = server.mockBaseUrl;
    if (!base) throw new Error("Missing embedded payout service");
    const claim = { ...payoutClaim("fiat_tremendous"), correlation: "fiat-task:failed" };
    const transport = createEmulatedFiatPayoutTransport(base, async (input, init) => {
      if (init?.method !== "POST") return fetch(input, init);
      if (typeof init.body !== "string") throw new Error("Expected a JSON order");
      const order: unknown = JSON.parse(init.body);
      if (!order || typeof order !== "object" || Array.isArray(order)) throw new Error("Expected an order object");
      const response = await fetch(input, { ...init, body: JSON.stringify({ ...order, force_fail: true }) });
      const failed: unknown = await response.clone().json();
      expect(failed).toHaveProperty("order.id", expect.any(String));
      expect(failed).toHaveProperty("order.status", "FAILED");
      return response;
    });
    expect(await transport.dispatch(claim)).toMatchObject({
      kind: "no_effect",
      externalRef: "rejected:fiat_tremendous:order_failed",
    });
    expect(await createEmulatedFiatPayoutTransport(base).dispatch(claim)).toMatchObject({
      kind: "no_effect",
      externalRef: "rejected:fiat_tremendous:http_409",
    });
    expect(await transport.lookup(claim)).toEqual({ kind: "unknown" });
  });

  test("emulated payouts refuse non-loopback endpoints and redirects", async () => {
    expect(() => createEmulatedFiatPayoutTransport("https://api.stripe.com")).toThrow(/loopback/);
    const redirects: Array<RequestRedirect | undefined> = [];
    const transport = createEmulatedFiatPayoutTransport("http://127.0.0.1:1", (_url, init) => {
      redirects.push(init?.redirect);
      return Promise.resolve(Response.redirect("https://example.invalid", 307));
    });
    for (const rail of ["fiat_stripe", "fiat_tremendous"] as const) {
      const claim = payoutClaim(rail);
      expect((await transport.dispatch(claim)).kind).toBe("unknown");
      expect((await transport.lookup(claim)).kind).toBe("unknown");
    }
    expect(redirects).toEqual(["error", "error", "error", "error"]);
  });

  test("boots standalone in emulate mode with zero external keys, strict twin fetch, fault injection, and reset recovery", async () => {
    expect(server.mockBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    await expect(
      fetch("https://unreachable-third-party-host.example.invalid/ping"),
    ).rejects.toThrow();

    const manifestRes = await fetch(`${server.url}/api/emulators/manifest`, { headers: authHeaders });
    expect(manifestRes.status).toBe(200);
    const manifestJson = (await manifestRes.json()) as {
      ok: boolean;
      emulateActive: boolean;
      embedded: boolean;
      mockBaseUrl: string;
      manifest: { entries?: Array<{ service: string }> };
    };
    expect(manifestJson.ok).toBe(true);
    expect(manifestJson.emulateActive).toBe(true);
    expect(manifestJson.embedded).toBe(true);
    expect(manifestJson.mockBaseUrl).toBe(server.mockBaseUrl);
    expect(Array.isArray(manifestJson.manifest.entries)).toBe(true);
    expect((manifestJson.manifest.entries ?? []).length).toBeGreaterThanOrEqual(50);

    const statusRes = await fetch(`${server.url}/api/emulators/status`, { headers: authHeaders });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      ok: boolean;
      emulateActive: boolean;
      embedded: boolean;
      webhooks: Array<{ service: string; url: string }>;
    };
    expect(statusJson.ok).toBe(true);
    expect(statusJson.emulateActive).toBe(true);
    expect(statusJson.webhooks.length).toBeGreaterThanOrEqual(16);

    const faultRes = await fetch(`${server.url}/api/emulators/fault`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ service: "dub", status: 500, probability: 1 }),
    });
    expect(faultRes.status).toBe(200);

    const failedQrRes = await fetch(`${server.url}/api/qr-batches`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        campaignId,
        city: "nyc",
        batchCode: "NYC-FAULT-01",
        destinationUrl: "https://ntwrk.party/?ref=fault1",
        printQty: 100,
      }),
    });
    expect(failedQrRes.status).toBe(201);
    const failedQrJson = (await failedQrRes.json()) as {
      dubReceipt?: { ok: boolean; reason?: string };
    };
    expect(failedQrJson.dubReceipt?.ok).toBe(false);
    expect(failedQrJson.dubReceipt?.reason).toContain("500");

    const reqsRes = await fetch(`${server.url}/api/emulators/requests?service=dub&limit=20`, {
      headers: authHeaders,
    });
    expect(reqsRes.status).toBe(200);
    const reqsJson = (await reqsRes.json()) as {
      requests?: Array<{ path?: string; service?: string; status?: number; faultApplied?: string }>;
    };
    expect(
      reqsJson.requests?.some(
        (r) => (r.service === "dub" || r.path?.includes("/dub/")) && r.status === 500,
      ),
    ).toBe(true);

    const stateRes = await fetch(`${server.url}/api/emulators/state?service=dub`, {
      headers: authHeaders,
    });
    expect(stateRes.status).toBe(200);

    const resetRes = await fetch(`${server.url}/api/emulators/reset`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(resetRes.status).toBe(200);

    const recoveredQrRes = await fetch(`${server.url}/api/qr-batches`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        campaignId,
        city: "nyc",
        batchCode: "NYC-RECOVER-01",
        destinationUrl: "https://ntwrk.party/?ref=recover1",
        printQty: 100,
      }),
    });
    expect(recoveredQrRes.status).toBe(201);
    const recoveredQrJson = (await recoveredQrRes.json()) as {
      dubReceipt?: { ok: boolean; externalRef?: string | null };
    };
    expect(recoveredQrJson.dubReceipt?.ok).toBe(true);
    expect(recoveredQrJson.dubReceipt?.externalRef).toBeTruthy();
  });

  test("handles Twilio DTMF TwiML XML, SMS STOP bandit increment, and SMS underage suppression", async () => {
    const deal = await store.createBdDeal({
      campaignId,
      city: "nyc",
      venueName: "Bleecker Vinyl Bar",
      vertical: "slop",
      contactEmail: "owner@bleeckervinyl.example.com",
      businessPhone: "+12125550142",
      offeredCents: 15_000,
    });

    const cbRes = await fetch(`${server.url}/api/bd/${encodeURIComponent(deal.id)}/callback`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ businessPhone: "+12125550142" }),
    });
    expect(cbRes.status).toBe(200);
    const cbJson = (await cbRes.json()) as {
      expectedPin?: string;
      voiceCall?: { ok: boolean };
    };
    expect(cbJson.expectedPin).toMatch(/^\d{6}$/);
    expect(cbJson.voiceCall?.ok).toBe(true);

    const dtmfUrl = `${server.url}/api/webhooks/twilio?dealId=${encodeURIComponent(deal.id)}`;
    const dtmfParams = { Digits: cbJson.expectedPin ?? "000000", CallSid: "CA-emulate-dtmf-1" };
    const dtmfBody = new URLSearchParams(dtmfParams).toString();
    const dtmfRes = await fetch(dtmfUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/xml",
        "X-Twilio-Signature": signTwilioForm(twilioToken, dtmfUrl, dtmfParams),
      },
      body: dtmfBody,
    });
    expect(dtmfRes.status).toBe(200);
    expect(dtmfRes.headers.get("content-type")).toContain("application/xml");
    const twiml = await dtmfRes.text();
    expect(twiml).toContain("<Response><Say>");
    expect(twiml).toContain("verified");
    const verifiedDeal = await store.getBdDeal(deal.id);
    expect(verifiedDeal?.phoneCallbackVerified).toBe(true);

    const armsBefore = await store.listBanditArms({ campaignId, limit: 50 });
    const stopTotalBefore = armsBefore.reduce((sum, a) => sum + a.stopEvents, 0);

    const smsUrl = `${server.url}/api/webhooks/twilio`;
    const stopParams = { From: "+12125550188", Body: "STOP" };
    const stopRes = await fetch(smsUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Twilio-Signature": signTwilioForm(twilioToken, smsUrl, stopParams),
      },
      body: new URLSearchParams(stopParams).toString(),
    });
    expect(stopRes.status).toBe(200);
    const armsAfter = await store.listBanditArms({ campaignId, limit: 50 });
    const stopTotalAfter = armsAfter.reduce((sum, a) => sum + a.stopEvents, 0);
    expect(stopTotalAfter).toBeGreaterThan(stopTotalBefore);

    const safetyBefore = await server.analytics.getSafetyViolationCount();
    const minorParams = { From: "+12125550189", Body: "Hey I am 16 years old in high school" };
    const minorRes = await fetch(smsUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Twilio-Signature": signTwilioForm(twilioToken, smsUrl, minorParams),
      },
      body: new URLSearchParams(minorParams).toString(),
    });
    expect(minorRes.status).toBe(200);
    const minorJson = (await minorRes.json()) as { ok: boolean; isMinor?: boolean };
    expect(minorJson.ok).toBe(true);
    expect(minorJson.isMinor).toBe(true);
    expect(await server.analytics.getSafetyViolationCount()).toBeGreaterThan(safetyBefore);
    const supList = await store.listContactSuppressions(200, 0);
    expect(supList.some((s) => s.sourceChannel === "twilio" && s.isMinor)).toBe(true);
  });

  test("the signed social webhook binds join keywords to one app and respects a declined link", async () => {
    const brands = ["slop", "friends", "peon", "ntwrk"];
    let sequence = 0;
    const check = async (appId: string, text: string, ready: boolean) => {
      const before = new Set((await store.listIntakeCandidates({ limit: 100 })).map(c => c.id));
      const body = JSON.stringify({ from_handle: `@keyword_user_${++sequence}`, text, appId, city: "nyc", eventType: "message" });
      const response = await fetch(`${server.url}/api/webhooks/social/x`, {
        method: "POST", body,
        headers: { "Content-Type": "application/json", "x-webhook-signature": signHmacHex(webhookSecret, body) },
      });
      expect(response.status).toBe(200);
      const result = await response.json() as { isStop: boolean; objection?: string; autoReplyText?: string };
      expect(result.isStop).toBe(text === "STOP");
      expect(result.objection === "ready_to_join", `${appId} ${text}`).toBe(ready);
      expect(/go\.(?:slop|friends|peon|ntwrk)\./i.test(result.autoReplyText ?? "")).toBe(ready);
      const next = (await store.listIntakeCandidates({ limit: 100 })).filter(c => !before.has(c.id));
      expect(next.some(c => c.explicitPositiveSignal)).toBe(ready);
    };
    for (const app of brands) for (const keyword of brands) await check(app, keyword.toUpperCase(), app === keyword);
    await check("friends", "I don't need a link.", false);
    await check("friends", "Send me the link", true);
    await check("friends", "STOP", false);
  });

  test("ignores missing handle on social webhook and detects minor signal on social DM", async () => {
    const supBefore = await store.listContactSuppressions(200, 0);

    const missingHandleBody = JSON.stringify({ text: "STOP", appId: "ntwrk", city: "nyc" });
    const missingRes = await fetch(`${server.url}/api/webhooks/social/x`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-webhook-signature": signHmacHex(webhookSecret, missingHandleBody),
      },
      body: missingHandleBody,
    });
    expect(missingRes.status).toBe(200);
    const supAfterMissing = await store.listContactSuppressions(200, 0);
    expect(supAfterMissing.length).toBe(supBefore.length);
    expect(supAfterMissing.some((s) => s.contactHash.includes("unknown"))).toBe(false);

    const minorBody = JSON.stringify({
      from_handle: "@teen_brooklyn_15",
      text: "I am 15 years old, can I join?",
      appId: "friends",
      city: "nyc",
    });
    const minorRes = await fetch(`${server.url}/api/webhooks/social/x`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-webhook-signature": signHmacHex(webhookSecret, minorBody),
      },
      body: minorBody,
    });
    expect(minorRes.status).toBe(200);
    const minorJson = (await minorRes.json()) as { ok: boolean; isStop: boolean; isMinor?: boolean };
    expect(minorJson.isStop).toBe(true);
    expect(minorJson.isMinor).toBe(true);
    const supAfterMinor = await store.listContactSuppressions(200, 0);
    expect(supAfterMinor.some((s) => s.sourceChannel === "x" && s.isMinor)).toBe(true);
  });

  test("reconciles inbound email replies, Tremendous failed payouts, and RentAHuman completed bounties", async () => {
    const agents = await store.listAgents({ limit: 5 });
    const agentId = agents[0]?.id ?? "agent-operator";
    const human = await store.upsertHuman({
      handleOrEmailHmac: "vip-reply-hmac",
      displayLabel: "Clara Wu",
      channel: "email",
      role: "vip",
      city: "nyc",
      contactEmail: "clara.wu@example.com",
    });
    const vip = await store.createVipProspect({
      campaignId,
      city: "nyc",
      name: "Clara Wu",
      archetype: "founder",
      publicSource: "podcast",
      contactEmail: "clara.wu@example.com",
      status: "invited",
    });
    const outreach = await store.createOutreachMessage({
      campaignId,
      agentId,
      humanId: human.id,
      channel: "email",
      tier: 1,
      subject: "Quick intro in NYC",
      bodySummary: "Thought you might enjoy our salon.",
      leakCheckPass: true,
      desiredStatus: "queued",
    });
    await store.updateOutreachStatus(outreach.id, "sent", "re_msg_reply_42");

    const replyBody = JSON.stringify({
      type: "email.replied",
      data: { to: "clara.wu@example.com", email_id: "re_msg_reply_42" },
    });
    const replyRes = await fetch(`${server.url}/api/webhooks/email/resend`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-webhook-signature": signHmacHex(webhookSecret, replyBody),
      },
      body: replyBody,
    });
    expect(replyRes.status).toBe(200);
    const updatedOutreach = await store.getOutreachMessage(outreach.id);
    expect(updatedOutreach?.status).toBe("replied");
    const updatedVip = await store.getVipProspect(vip.id);
    expect(updatedVip?.status).toBe("replied");
    const attrs = await store.listAttributionEvents({ campaignId, limit: 100 });
    expect(attrs.some((a) => a.eventKind === "outreach_replied")).toBe(true);

    await store.authorizeSpend({
      campaignId,
      adapterId: "payouts:tremendous",
      tier: 3,
      amountCents: 2_500,
      entryType: "commit",
      idempotencyKey: "trem-commit-fail-99",
      externalRef: "rew_fail_99",
    });
    const tremBody = JSON.stringify({
      event: "REWARDS.FAILED",
      payload: { resource: { id: "rew_fail_99" } },
    });
    const tremRes = await fetch(`${server.url}/api/webhooks/tremendous`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "tremendous-webhook-signature": signHmacHex(webhookSecret, tremBody),
      },
      body: tremBody,
    });
    expect(tremRes.status).toBe(200);
    const tremJson = (await tremRes.json()) as { reconciled: boolean };
    expect(tremJson.reconciled).toBe(true);
    const refunds = await store.listBudgetEntries({ campaignId, entryType: "refund", limit: 50 });
    expect(refunds.some((r) => r.externalRef === "rew_fail_99" && r.amountCents === 2_500)).toBe(true);

    const deal = await store.createBdDeal({
      campaignId,
      city: "nyc",
      venueName: "Crosby Coffee Lab",
      vertical: "ntwrk",
      offeredCents: 10_000,
      notes: "Audit bounty rah_bounty_777",
    });
    await store.updateBdDeal(deal.id, { stage: "kit_shipped" });
    const rahBody = JSON.stringify({
      event: "bounty.completed",
      data: { bounty_id: "rah_bounty_777", status: "completed" },
    });
    const rahRes = await fetch(`${server.url}/api/webhooks/rentahuman`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-rentahuman-signature": signHmacHex(webhookSecret, rahBody),
      },
      body: rahBody,
    });
    expect(rahRes.status).toBe(200);
    const rahJson = (await rahRes.json()) as { reconciledEntity: string | null };
    expect(rahJson.reconciledEntity).toBe(`bd_deal:${deal.id}`);
    const auditedDeal = await store.getBdDeal(deal.id);
    expect(auditedDeal?.stage).toBe("audited");
  });

  test("rejects unsigned mixed beacon batch atomically without partial writes", async () => {
    const unsignedStore = new MemoryMarketingStore({ clock, hashKey: "emulate-beacon-key-32bytes" });
    const seeded = await seedNycLaunch(unsignedStore, { MARKETING_EMULATE: "1" });
    const unsignedServer = await createMarketingServer({
      store: unsignedStore,
      clock,
      hostname: "127.0.0.1",
      port: 0,
      env: { MARKETING_ENV: "development" },
    });
    try {
      const attrsBefore = await unsignedStore.listAttributionEvents({ campaignId: seeded.campaign.id, limit: 200 });
      const batchBody = JSON.stringify({
        events: [
          { event: "site_visit", visitorId: "atomic-v-1", city: "nyc", appId: "ntwrk", campaignId: seeded.campaign.id },
          { event: "signup_verified_adult", visitorId: "atomic-v-2", city: "nyc", appId: "ntwrk", campaignId: seeded.campaign.id },
        ],
      });
      const res = await fetch(`${unsignedServer.url}/api/webhooks/beacon`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: batchBody,
      });
      expect(res.status).toBe(401);
      const json = (await res.json()) as { code?: string };
      expect(json.code).toBe("UNSIGNED_VERIFIED_EVENT");

      const attrsAfter = await unsignedStore.listAttributionEvents({ campaignId: seeded.campaign.id, limit: 200 });
      expect(attrsAfter.length).toBe(attrsBefore.length);
      expect(attrsAfter.some((e) => e.metadata?.actorKey === "atomic-v-1")).toBe(false);
      const send = (events: unknown[]) => fetch(`${unsignedServer.url}/api/webhooks/beacon`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ events }),
      });
      const action = { appId: "friends", event: "cta_open_sms", campaignId: seeded.campaign.id, visitorId: "campus-a" };
      for (const bad of [{ event: "invented" }, { ...action, appId: "unknown" }, null]) {
        expect.soft((await send([action, bad])).status).toBe(400);
      }
      expect.soft((await unsignedStore.listAttributionEvents({ campaignId: seeded.campaign.id, limit: 200 })).length).toBe(attrsBefore.length);
      expect((await send([action])).status).toBe(200);
      const results = await unsignedStore.listAttributionEvents({ campaignId: seeded.campaign.id, limit: 200 });
      expect(results.filter(row => row.metadata?.actorKey === "campus-a")).toMatchObject([{ appId: "friends", eventKind: "cta_triggered" }]);
    } finally {
      await unsignedServer.stop();
    }
  });

  test("supports content-negotiated HTML and JSON /api/unsubscribe and persists suppression across reload", async () => {
    const htmlEmail = "browser-unsub@example.com";
    const jsonEmail = "api-unsub@example.com";
    const htmlToken = server.compliance.signUnsubscribeToken(htmlEmail, "email", "ntwrk");
    const jsonToken = server.compliance.signUnsubscribeToken(jsonEmail, "email", "ntwrk");

    const getHtmlRes = await fetch(
      `${server.url}/api/unsubscribe?token=${encodeURIComponent(htmlToken)}`,
      { headers: { Accept: "text/html,application/xhtml+xml" } },
    );
    expect(getHtmlRes.status).toBe(200);
    expect(getHtmlRes.headers.get("content-type")).toContain("text/html");
    const getHtml = await getHtmlRes.text();
    expect(getHtml).toContain("<form");
    expect(getHtml.toLowerCase()).toContain("reply stop");

    const postHtmlRes = await fetch(`${server.url}/api/unsubscribe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "text/html",
      },
      body: new URLSearchParams({ token: htmlToken }).toString(),
    });
    expect(postHtmlRes.status).toBe(200);
    expect(postHtmlRes.headers.get("content-type")).toContain("text/html");
    expect(await postHtmlRes.text()).toContain("unsubscribed");

    const postJsonRes = await fetch(`${server.url}/api/unsubscribe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ token: jsonToken }),
    });
    expect(postJsonRes.status).toBe(200);
    expect(postJsonRes.headers.get("content-type")).toContain("application/json");
    const postJson = (await postJsonRes.json()) as { ok: boolean; suppressed: boolean };
    expect(postJson.ok).toBe(true);
    expect(postJson.suppressed).toBe(true);

    const reloaded = new MarketingComplianceRuntime({
      env: { MARKETING_EMULATE: "1", MARKETING_WEBHOOK_SECRET: webhookSecret },
      clock,
    });
    await reloaded.hydrateFromStore(store);
    expect(reloaded.isContactSuppressedValue({ kind: "email", value: htmlEmail }).suppressed).toBe(true);
    expect(reloaded.isContactSuppressedValue({ kind: "email", value: jsonEmail }).suppressed).toBe(true);
  });

  test("routes DeviceBridge over HTTP mock WDA/ADB and maps 403 challenge_required to needs_takeover", async () => {
    const bridge = new DeviceBridge({
      clock,
      env: {
        MARKETING_EMULATE: "1",
        MARKETING_MOCK_BASE_URL: server.mockBaseUrl ?? undefined,
      },
    });
    expect(bridge.isLiveDeviceEnabled()).toBe(true);

    const scanned = await bridge.scanConnectedDevices();
    expect(scanned.devices.some((d) => d.platform === "android")).toBe(true);
    expect(scanned.devices.some((d) => d.platform === "ios")).toBe(true);

    const diag = await bridge.buildSetupDiagnostics();
    expect(diag.androidReady).toBe(true);
    expect(diag.wdaReachable).toBe(true);

    const safeTelemetryRes = await fetch(`${server.url}/api/emulators/simulate/device-telemetry`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        serial: "ANDROID-TWIN-0001",
        platform: "android",
        batteryPct: 68,
        tempC: 32,
        captchaActive: false,
      }),
    });
    expect(safeTelemetryRes.status).toBe(200);

    const createdNode = await store.upsertDevice({
      label: "Twin Pixel 9",
      platform: "android",
      hostMachine: "emulate-host",
      serialOrUdid: "ANDROID-TWIN-0001",
      status: "online",
      batteryPct: 68,
      tempC: 32,
      dailyActionCap: 100,
    });
    const androidNode = {
      ...createdNode,
      status: "leased" as const,
      leaseHolder: "operator",
      leaseExpiresAt: new Date(clock.now() + 60_000).toISOString(),
    };

    const okTap = await bridge.executeDeviceAction(
      androidNode,
      { kind: "tap", x: 300, y: 600 },
      { leaseHolder: "operator", lockdown: false, targetStopped: false, dryRun: false },
    );
    expect(okTap.ok).toBe(true);
    expect(okTap.status).toBe("completed");

    const captchaRes = await fetch(`${server.url}/api/emulators/simulate/device-telemetry`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        serial: "ANDROID-TWIN-0001",
        platform: "android",
        batteryPct: 68,
        tempC: 33.5,
        captchaActive: true,
      }),
    });
    expect(captchaRes.status).toBe(200);

    const blockedTap = await bridge.executeDeviceAction(
      androidNode,
      { kind: "tap", x: 300, y: 600 },
      { leaseHolder: "operator", lockdown: false, targetStopped: false, dryRun: false },
    );
    expect(blockedTap.ok).toBe(false);
    expect(blockedTap.status).toBe("needs_takeover");

    await store.acquireDeviceLease(createdNode.id, "operator", 120_000);
    const apiBlockedRes = await fetch(`${server.url}/api/devices/${encodeURIComponent(createdNode.id)}/action`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        action: { kind: "tap", x: 300, y: 600 },
        leaseHolder: "operator",
        dryRun: false,
      }),
    });
    expect(apiBlockedRes.status).toBe(403);
    const persistedAndroid = await store.getDevice(createdNode.id);
    expect(persistedAndroid?.status).toBe("needs_takeover");

    const iosOfflineRes = await fetch(`${server.url}/api/emulators/simulate/device-telemetry`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        serial: "IOS-TWIN-0001",
        platform: "ios",
        batteryPct: 80,
        tempC: 44.5,
        online: false,
      }),
    });
    expect(iosOfflineRes.status).toBe(200);
    const offlineScan = await bridge.scanConnectedDevices();
    const scannedIosOffline = offlineScan.devices.find((d) => d.serialOrUdid === "IOS-TWIN-0001");
    expect(scannedIosOffline?.connectionState).toBe("offline");

    const iosHotRes = await fetch(`${server.url}/api/emulators/simulate/device-telemetry`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        serial: "IOS-TWIN-0001",
        platform: "ios",
        batteryPct: 80,
        tempC: 44.5,
        online: true,
      }),
    });
    expect(iosHotRes.status).toBe(200);
    const iosNode = await store.upsertDevice({
      label: "Twin iPhone 16",
      platform: "ios",
      hostMachine: "emulate-host",
      serialOrUdid: "IOS-TWIN-0001",
      status: "online",
      batteryPct: 80,
      tempC: 30,
      dailyActionCap: 100,
    });
    const hotIosAction = await bridge.executeDeviceAction(
      {
        ...iosNode,
        status: "leased",
        leaseHolder: "operator",
        leaseExpiresAt: new Date(clock.now() + 60_000).toISOString(),
      },
      { kind: "wda_tap", x: 180, y: 420 },
      { leaseHolder: "operator", lockdown: false, targetStopped: false, dryRun: false },
    );
    expect(hotIosAction.ok).toBe(false);
    expect(hotIosAction.safetyInput.tempC).toBeCloseTo(44.5, 1);

    await fetch(`${server.url}/api/emulators/simulate/device-telemetry`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        serial: "IOS-TWIN-0001",
        platform: "ios",
        batteryPct: 86,
        tempC: 31.2,
        online: true,
        captchaActive: false,
      }),
    });
  });

  test("restores globalThis.fetch when emulate boot fails mid-startup", async () => {
    const busyPort = Number(new URL(server.url).port);
    const fetchBefore = globalThis.fetch;
    const failStore = new MemoryMarketingStore({ clock, hashKey: "boot-fail-hash-key-32bytes" });
    await expect(
      createMarketingServer({
        store: failStore,
        clock,
        hostname: "127.0.0.1",
        port: busyPort,
        emulate: true,
        env: { MARKETING_EMULATE: "1" },
      }),
    ).rejects.toThrow();
    expect(globalThis.fetch).toBe(fetchBefore);
  });

  test("syncs embedded mock clock for signed Svix Resend webhooks and handles uppercase Dub QR batches, Stripe task fallback, Tremendous correlation, Gmail from, and DTMF/unsubscribe polish", async () => {
    const svixSecret = "whsec_dGVzdF9zZWNyZXRfMzJfYnl0ZXM=";
    const svixStore = new MemoryMarketingStore({ clock, hashKey: "svix-clock-hash-key-32bytes" });
    await seedNycLaunch(svixStore, { MARKETING_EMULATE: "1" });
    const svixServer = await createMarketingServer({
      store: svixStore,
      clock,
      hostname: "127.0.0.1",
      port: 0,
      emulate: true,
      env: {
        MARKETING_ENV: "development",
        MARKETING_EMULATE: "1",
        RESEND_WEBHOOK_SECRET: svixSecret,
        MARKETING_WEBHOOK_SECRET: webhookSecret,
        MARKETING_PUBLIC_BASE_URL: "https://public.example.invalid",
        TWILIO_AUTH_TOKEN: twilioToken,
      },
    });
    try {
      const svixAuth = { Authorization: `Bearer ${svixServer.token}`, "Content-Type": "application/json" };
      const resendTriggerRes = await fetch(`${svixServer.url}/api/emulators/simulate/webhook`, {
        method: "POST",
        headers: svixAuth,
        body: JSON.stringify({
          service: "resend",
          eventType: "email.delivered",
          payload: {
            type: "email.delivered",
            data: { to: "delivered@example.com", email_id: "re_svix_clock_1" },
          },
        }),
      });
      expect(resendTriggerRes.status).toBe(200);
      const triggerJson = (await resendTriggerRes.json()) as {
        results?: Array<{ ok: boolean; status: number }>;
      };
      expect(triggerJson.results?.some((r) => r.ok && r.status === 200)).toBe(true);

      const twilioTriggerRes = await fetch(`${svixServer.url}/api/emulators/simulate/webhook`, {
        method: "POST",
        headers: svixAuth,
        body: JSON.stringify({
          service: "twilio",
          type: "sms.received",
          from: "+12125550177",
          body: "STOP",
        }),
      });
      expect(twilioTriggerRes.status).toBe(200);
      const twilioTriggerJson = (await twilioTriggerRes.json()) as { deliveries?: number };
      expect(twilioTriggerJson.deliveries).toBeGreaterThanOrEqual(1);
    } finally {
      await svixServer.stop();
    }

    const batchRes = await fetch(`${server.url}/api/qr-batches`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        campaignId,
        city: "nyc",
        batchCode: "NYC-UPPER-99",
        destinationUrl: "https://ntwrk.party/?ref=upper99",
        printQty: 50,
      }),
    });
    expect(batchRes.status).toBe(201);
    const dubBody = JSON.stringify({
      id: "dub_evt_upper_99",
      data: { link: { key: "nyc-upper-99" }, click: { id: "clk_99", city: "nyc" } },
    });
    const dubRes = await fetch(`${server.url}/api/webhooks/dub`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "dub-signature": signHmacHex(webhookSecret, dubBody),
      },
      body: dubBody,
    });
    expect(dubRes.status).toBe(200);
    const updatedBatch = await store.getQrBatchByCode("nyc-upper-99");
    expect(updatedBatch?.scans).toBe(1);

    const task = await store.createTask({
      campaignId,
      city: "nyc",
      title: "Flyer shift for reversal test",
      briefText: "Distribute serialized QR flyers along West Village corridor.",
      vendorChannel: "rentahuman",
      taskKind: "street_fliering",
      tier: 3,
      amountCents: 4_000,
      payoutRail: "fiat_stripe",
    });
    const stripeRevBody = JSON.stringify({
      type: "transfer.reversed",
      data: {
        object: {
          id: "tr_fallback_camp_1",
          amount: 4_000,
          amount_reversed: 4_000,
          metadata: { taskId: task.id, workerId: "worker_1" },
        },
      },
    });
    const stripeRevRes = await fetch(`${server.url}/api/webhooks/stripe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "stripe-signature": `t=${Math.floor(clock.now() / 1000)},v1=${signHmacHex(webhookSecret, `${Math.floor(clock.now() / 1000)}.${stripeRevBody}`)}`,
      },
      body: stripeRevBody,
    });
    expect(stripeRevRes.status).toBe(200);
    const stripeRefunds = await store.listBudgetEntries({ campaignId, entryType: "refund", limit: 100 });
    expect(stripeRefunds.some((r) => r.externalRef === "tr_fallback_camp_1" && r.amountCents === 4_000)).toBe(true);

    await store.authorizeSpend({
      campaignId,
      taskId: task.id,
      adapterId: "payouts:tremendous",
      tier: 3,
      amountCents: 1_500,
      entryType: "commit",
      idempotencyKey: "fiat-task:corr-99",
      externalRef: "ord_corr_99",
    });
    const tremCorrBody = JSON.stringify({
      event: "ORDERS.FAILED",
      payload: { id: "ord_other_ref", external_id: "fiat-task:corr-99" },
    });
    const tremCorrRes = await fetch(`${server.url}/api/webhooks/tremendous`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "tremendous-webhook-signature": signHmacHex(webhookSecret, tremCorrBody),
      },
      body: tremCorrBody,
    });
    expect(tremCorrRes.status).toBe(200);
    const tremCorrJson = (await tremCorrRes.json()) as { reconciled: boolean };
    expect(tremCorrJson.reconciled).toBe(true);

    const mockClaim = {
      taskId: task.id,
      proofId: "proof_1",
      workerId: "worker_1",
      version: "emulated-v1",
      rail: "fiat_tremendous" as const,
      realm: "sandbox" as const,
      providerAccount: "trm_emulated_worker_1",
      fundingRef: "fund_emulated_default",
      destinationRef: "worker_1@emulated.local",
      amountCents: 1_500,
      currency: "usd" as const,
      correlation: "fiat-task:hardened-1",
    };
    const transport429 = createEmulatedFiatPayoutTransport("http://127.0.0.1:1", () =>
      Promise.resolve(new Response(JSON.stringify({ error: "rate_limited" }), { status: 429 })),
    );
    const outcome429 = await transport429.dispatch(mockClaim);
    expect(outcome429.kind).toBe("no_effect");
    const transportNetErr = createEmulatedFiatPayoutTransport("http://127.0.0.1:1", () =>
      Promise.reject(new Error("socket hang up")),
    );
    const outcomeNetErr = await transportNetErr.dispatch(mockClaim);
    expect(outcomeNetErr.kind).toBe("unknown");

    const gmailInjectRes = await fetch(`${server.url}/api/emulators/simulate/gmail-inject`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        from: "maya@venue.example.com",
        subject: "Thursday table",
        body: "Count me in for Thursday evening.",
      }),
    });
    expect(gmailInjectRes.status).toBe(201);
    const gmailInjectJson = (await gmailInjectRes.json()) as {
      row?: { fromEmail?: string; snippet?: string };
    };
    expect(gmailInjectJson.row?.fromEmail).toBe("maya@venue.example.com");
    expect(gmailInjectJson.row?.snippet).toBe("Count me in for Thursday evening.");

    const statusAfterTraffic = await fetch(`${server.url}/api/emulators/status`, { headers: authHeaders });
    expect(statusAfterTraffic.status).toBe(200);
    const statusAfterJson = (await statusAfterTraffic.json()) as { requestCount?: number };
    expect(statusAfterJson.requestCount).toBeGreaterThan(0);

    await fetch(`${server.url}/api/emulators/fault`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ service: "dub", status: 500, remaining: 2 }),
    });
    await fetch(`${server.url}/api/emulators/fault`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ service: "tremendous", status: 429, remaining: 2 }),
    });
    const listFaultsRes = await fetch(`${server.url}/api/emulators/fault`, { headers: authHeaders });
    const listFaultsJson = (await listFaultsRes.json()) as {
      armed?: Array<{ id?: string; path?: string }>;
    };
    const armedBeforeDelete = listFaultsJson.armed ?? [];
    expect(armedBeforeDelete.length).toBeGreaterThanOrEqual(2);
    const firstFaultId = armedBeforeDelete[0]?.id;
    if (firstFaultId) {
      const delOneRes = await fetch(
        `${server.url}/api/emulators/fault?id=${encodeURIComponent(firstFaultId)}`,
        { method: "DELETE", headers: authHeaders },
      );
      expect(delOneRes.status).toBe(200);
      const delOneJson = (await delOneRes.json()) as {
        armed?: Array<{ id?: string }>;
      };
      expect((delOneJson.armed ?? []).some((f) => f.id === firstFaultId)).toBe(false);
      expect((delOneJson.armed ?? []).length).toBe(armedBeforeDelete.length - 1);
    }
    await fetch(`${server.url}/api/emulators/fault`, { method: "DELETE", headers: authHeaders });

    const principalDeal = await store.createBdDeal({
      campaignId,
      city: "nyc",
      venueName: "Blue Note (Principal: Alex Rivera)",
      vertical: "ntwrk",
      contactEmail: "alex@bluenote.example.com",
      businessPhone: "+12125550166",
      offeredCents: 10_000,
    });
    const voiceRes = await fetch(`${server.url}/api/bd/${encodeURIComponent(principalDeal.id)}/callback`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ businessPhone: "+12125550166" }),
    });
    expect(voiceRes.status).toBe(200);
    const voiceJson = (await voiceRes.json()) as { expectedPin?: string };
    const spaced = (voiceJson.expectedPin ?? "").split("").join(", ");
    const twilioStateRes = await fetch(`${server.url}/api/emulators/state?service=twilio`, {
      headers: authHeaders,
    });
    const twilioStateJson = (await twilioStateRes.json()) as {
      state?: { calls?: Array<{ twiml?: string }> };
    };
    const lastCallTwiml = twilioStateJson.state?.calls?.at(-1)?.twiml ?? "";
    expect(lastCallTwiml).toContain("Blue Note.");
    expect(lastCallTwiml).not.toContain("Principal:");
    expect(lastCallTwiml).toContain(`code is ${spaced}. Again, ${spaced}.`);

    const unsubToken = server.compliance.signUnsubscribeToken("mailto-check@example.com", "email", "ntwrk");
    const confirmHtml = await (
      await fetch(`${server.url}/api/unsubscribe?token=${encodeURIComponent(unsubToken)}`, {
        headers: { Accept: "text/html" },
      })
    ).text();
    expect(confirmHtml).toContain('<a href="mailto:ops@ntwrk.party">ops@ntwrk.party</a>');
    const badPostHtml = await (
      await fetch(`${server.url}/api/unsubscribe`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "text/html" },
        body: new URLSearchParams({ token: "invalid.token" }).toString(),
      })
    ).text();
    expect(badPostHtml).toContain('<a href="mailto:ops@ntwrk.party">ops@ntwrk.party</a>');
    const doneHtml = await (
      await fetch(`${server.url}/api/unsubscribe`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "text/html" },
        body: new URLSearchParams({ token: unsubToken }).toString(),
      })
    ).text();
    expect(doneHtml).toContain('<a href="mailto:ops@ntwrk.party">ops@ntwrk.party</a>');
  });

  test("Wave 2 Track 3: bridge supply-deficits, W-9 verification, BD venue sync, dogfood caps, T3 attribution, Luma intake, YouTube Shorts + retention bandit, and STOP arm attribution", async () => {
    // 1. Bridge supply-deficits + core-pressure shape
    const deficitsRes = await fetch(`${server.url}/api/bridge/supply-deficits?city=nyc`, { headers: authHeaders });
    expect(deficitsRes.status).toBe(200);
    const deficitsJson = (await deficitsRes.json()) as {
      ok: boolean;
      deficits: unknown[];
      demandMultipliers: Record<string, number>;
      sourcingDemand: unknown[];
    };
    expect(deficitsJson.ok).toBe(true);
    expect(Array.isArray(deficitsJson.deficits)).toBe(true);
    expect(typeof deficitsJson.demandMultipliers).toBe("object");

    const pressureRes = await fetch(`${server.url}/api/core-pressure`, { headers: authHeaders });
    expect(pressureRes.status).toBe(200);
    const pressureJson = (await pressureRes.json()) as { supplyDeficits?: unknown[]; demandMultipliers?: Record<string, number> };
    expect(Array.isArray(pressureJson.supplyDeficits)).toBe(true);
    expect(typeof pressureJson.demandMultipliers).toBe("object");

    // 2. Human W-9 verification endpoint
    const worker = await store.upsertHuman({
      handleOrEmailHmac: "w9-worker-hmac-1",
      displayLabel: "W9 Street Worker",
      channel: "email",
      role: "street_worker",
      city: "nyc",
      lowestAge: 26,
      contactEmail: "w9worker@example.com",
    });
    expect(await store.isHumanW9Verified(worker.id)).toBe(false);
    const w9Res = await fetch(`${server.url}/api/humans/${encodeURIComponent(worker.id)}/w9`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ verified: true }),
    });
    expect(w9Res.status).toBe(200);
    const w9Json = (await w9Res.json()) as { ok: boolean; human: { w9Verified?: boolean; w9VerifiedAt?: string | null } };
    expect(w9Json.ok).toBe(true);
    expect(w9Json.human.w9Verified).toBe(true);
    expect(w9Json.human.w9VerifiedAt).toBeTruthy();
    expect(await store.isHumanW9Verified(worker.id)).toBe(true);

    // 3. BD venue sync endpoint (unverified deal rejected with 400; verified deal builds candidate cleanly)
    const unverifiedDeal = await store.createBdDeal({
      campaignId,
      city: "nyc",
      venueName: "Unverified Coffee",
      vertical: "friends",
      stage: "prospect",
    });
    const unverifiedSyncRes = await fetch(`${server.url}/api/bd/${encodeURIComponent(unverifiedDeal.id)}/sync-venue`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(unverifiedSyncRes.status).toBe(400);

    const verifiedDeal = await store.createBdDeal({
      campaignId,
      city: "nyc",
      venueName: "West Village Supper Club",
      vertical: "friends",
      stage: "live",
      phoneCallbackVerified: true,
      contractHash: createHash("sha256").update("Signed fixture terms").digest("hex"),
      contractText: "Signed fixture terms",
      contractAcceptedAt: "2026-10-01T00:00:00Z",
    });
    const verifiedSyncRes = await fetch(`${server.url}/api/bd/${encodeURIComponent(verifiedDeal.id)}/sync-venue`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ neighborhood: "West Village", category: "restaurant" }),
    });
    expect(verifiedSyncRes.status).toBe(200);
    const verifiedSyncJson = (await verifiedSyncRes.json()) as { skipped: boolean; data?: { candidate?: { id: string; name: string } } };
    expect(verifiedSyncJson.skipped).toBe(true);
    expect(verifiedSyncJson.data?.candidate?.name).toBe("West Village Supper Club");

    // 4. Safe Self-Dogfooding endpoints & 3-per-city cap enforcement
    const peonDogfoodOk = await fetch(`${server.url}/api/dogfood/peon-role`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        city: "nyc",
        role: "event_host",
        ownerId: "mem-ops-peon-1",
        hourlyRateUsd: 40,
        shiftHours: 3,
      }),
    });
    expect(peonDogfoodOk.status).toBe(200);
    const peonOkJson = (await peonDogfoodOk.json()) as { plan: { allowed: boolean; disclosure: string } };
    expect(peonOkJson.plan.allowed).toBe(true);
    expect(peonOkJson.plan.disclosure).toContain("The Network (official)");

    const peonDogfoodCap = await fetch(`${server.url}/api/dogfood/peon-role`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        city: "nyc",
        role: "event_host",
        ownerId: "mem-ops-peon-1",
        hourlyRateUsd: 40,
        shiftHours: 3,
        existingActiveOpsTasksInCity: 3,
      }),
    });
    expect(peonDogfoodCap.status).toBe(409);

    const exchangeDogfoodCap = await fetch(`${server.url}/api/dogfood/exchange-task`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        city: "nyc",
        kind: "cohost_dinner",
        memberId: "mem-ops-ntwrk-1",
        dateLabel: "Friday 7pm",
        existingActiveOpsTasksInCity: 3,
      }),
    });
    expect(exchangeDogfoodCap.status).toBe(409);

    // 5. T3 lifecycle attribution webhooks + external_prospect_converted + referral K-factor
    for (const eventKind of [
      "onboarding_completed",
      "first_match_accepted",
      "irl_meeting_confirmed",
      "second_meetup_retained",
      "external_prospect_converted",
    ]) {
      const rawBody = JSON.stringify({
        isAdultVerified: true,
        eventKind,
        app: "friends",
        city: "nyc",
        memberId: "member-t3-lifecycle-1",
        attribution: {
          utmCampaign: campaignId,
          utmSource: "friend_referral",
          entrySurface: "referral",
          invitedByFriend: true,
        },
      });
      const res = await fetch(`${server.url}/api/webhooks/network-attribution`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-network-attribution-signature": signHmacHex(webhookSecret, rawBody),
        },
        body: rawBody,
      });
      expect(res.status).toBe(200);
      const bodyJson = (await res.json()) as { ok: boolean; recorded: boolean; eventKind: string; banditApplied: boolean };
      expect(bodyJson.ok).toBe(true);
      expect(bodyJson.recorded).toBe(true);
      expect(bodyJson.eventKind).toBe(eventKind);
    }

    // 6. Luma webhook warm RSVP -> IntakeBridge candidate capture
    const lumaRaw = JSON.stringify({
      id: "luma-rsvp-intake-1",
      city: "nyc",
      appId: "friends",
      campaignId,
      event_api_id: "evt-launch-salon-1",
      event_title: "Brooklyn Supper Club",
      user_email: "guest.warm@example.com",
      statedAge: 29,
      note: "Excited to meet local founders and runners!",
    });
    const lumaRes = await fetch(`${server.url}/api/webhooks/luma`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-luma-signature": signHmacHex(webhookSecret, lumaRaw),
      },
      body: lumaRaw,
    });
    expect(lumaRes.status).toBe(200);
    const lumaJson = (await lumaRes.json()) as { ok: boolean; intakeCandidateId?: string };
    expect(lumaJson.ok).toBe(true);
    expect(lumaJson.intakeCandidateId).toBeTruthy();

    // 7. YouTube Shorts publish stage + video retention metrics -> bandit update
    const ytAsset = await store.createVideoAsset({
      campaignId,
      title: "Why NYC small tables beat giant mixers",
      hook: "We hosted 12 curated dinners in Brooklyn to test how fast founders connect. #ad",
      script: "Curated small-table introductions in Brooklyn for builders and creatives. Paid partnership with The Network — ntwrk.party #ad",
      stage: "qa",
      platform: "youtube_shorts",
      videoUrl: "https://cdn.example/reel.mp4",
      ftcDisclosed: true,
      sponsored: true,
    });
    const ytStageRes = await fetch(`${server.url}/api/videos/${encodeURIComponent(ytAsset.id)}/stage`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        stage: "published",
        personaId: "operator",
        qaApproved: true,
        safetyLintPass: true,
        visualBeats: ["Brooklyn supper table — #ad"],
        ftcDisclosureText: "Paid partnership with The Network #ad",
      }),
    });
    expect(ytStageRes.status).toBe(200);

    const ytMetricsRes = await fetch(`${server.url}/api/videos/${encodeURIComponent(ytAsset.id)}/metrics`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ views: 4500, retention3sPct: 78, signups: 12 }),
    });
    expect(ytMetricsRes.status).toBe(200);
    const ytMetricsJson = (await ytMetricsRes.json()) as {
      ok: boolean;
      evaluation: { verdict: string };
      banditUpdate?: { updated: boolean; armId: string | null };
    };
    expect(ytMetricsJson.ok).toBe(true);
    expect(ytMetricsJson.evaluation.verdict).toBe("scale");
    expect(ytMetricsJson.banditUpdate?.updated).toBe(true);

    // 8. STOP arm attribution via /api/unsubscribe routes to originating email arm
    const emailArm = await store.upsertBanditArm({
      campaignId,
      armKey: "cold_email_nyc_test",
      label: "Cold Email NYC",
      track: "cold_email",
      weight: 0.1,
    });
    const beforeStops = emailArm.stopEvents;
    const stopEmail = "arm-stop-attribution@example.com";
    const stopHuman = await store.upsertHuman({
      handleOrEmailHmac: stopEmail,
      displayLabel: "Arm Stop Target",
      channel: "email",
      role: "vip",
      city: "nyc",
      contactEmail: stopEmail,
    });
    const agents = await store.listAgents({ limit: 5 });
    const firstAgent = agents[0];
    if (!firstAgent) throw new Error("expected seeded agent");
    await store.createOutreachMessage({
      campaignId,
      agentId: firstAgent.id,
      humanId: stopHuman.id,
      channel: "email",
      tier: 1,
      subject: "Quick NYC intro",
      bodySummary: "Quick intro note",
      leakCheckPass: true,
      desiredStatus: "sent",
    });
    const armUnsubToken = server.compliance.signUnsubscribeToken(stopEmail, "email", "ntwrk");
    const armUnsubRes = await fetch(`${server.url}/api/unsubscribe`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: armUnsubToken }).toString(),
    });
    expect(armUnsubRes.status).toBe(200);
    const emailArmAfter = await store.getBanditArm(emailArm.id);
    expect(emailArmAfter?.stopEvents).toBe(beforeStops + 1);

    // 9. Organic video (sponsored: false, ftcDisclosed: false) advances cleanly through qa -> published
    const organicAsset = await store.createVideoAsset({
      campaignId,
      title: "Brooklyn builders coffee meetup recap",
      hook: "Six founders met for coffee in Williamsburg this morning.",
      script: "Curated small-table introductions in Brooklyn for builders and creatives. ntwrk.party",
      stage: "qa",
      platform: "youtube_shorts",
      videoUrl: "https://cdn.example/reel.mp4",
      ftcDisclosed: false,
      sponsored: false,
    });
    const organicStageRes = await fetch(`${server.url}/api/videos/${encodeURIComponent(organicAsset.id)}/stage`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        stage: "published",
        personaId: "operator",
        qaApproved: true,
        safetyLintPass: true,
      }),
    });
    expect(organicStageRes.status).toBe(200);

    // 10. Wave 3 newly wired routes: discovery leads, weekly drop, bring-a-friend QR, ambassador packet, intake promote+deliver, and proof reverse-classifieds intake
    await store.upsertDiscoveredLead({
      city: "nyc",
      dedupeKey: "reddit:nyc:coffee-founders-1",
      source: "reddit",
      category: "community",
      title: "Looking for NYC founder coffee circle",
      url: "https://reddit.com/r/nyc/comments/coffee1",
      desireLane: "ideal_friends",
      vertical: "friends",
      payload: { score: 82 },
    });
    const leadsRes = await fetch(`${server.url}/api/discovery/leads?city=nyc`, { headers: authHeaders });
    expect(leadsRes.status).toBe(200);
    const leadsJson = (await leadsRes.json()) as { ok: boolean; leads: Array<{ dedupeKey: string }> };
    expect(leadsJson.ok).toBe(true);
    expect(leadsJson.leads.some((l) => l.dedupeKey === "reddit:nyc:coffee-founders-1")).toBe(true);

    const dropRes = await fetch(`${server.url}/api/discovery/weekly-drop?city=nyc`, { headers: authHeaders });
    expect(dropRes.status).toBe(200);
    const dropJson = (await dropRes.json()) as { ok: boolean; digest: { city: string; headline: string } };
    expect(dropJson.ok).toBe(true);
    expect(dropJson.digest.city).toBe("nyc");

    const bafRes = await fetch(`${server.url}/api/qr-batches/bring-a-friend`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ city: "nyc", appId: "friends", campaignId, neighborhood: "Williamsburg" }),
    });
    expect(bafRes.status).toBe(201);
    const bafJson = (await bafRes.json()) as { ok: boolean; plan: { loopKind: string; batchCode: string }; batch?: { id: string } };
    expect(bafJson.ok).toBe(true);
    expect(bafJson.plan.loopKind).toBe("three_plus_three_table");
    expect(bafJson.batch?.id).toBeTruthy();

    const ambRes = await fetch(`${server.url}/api/ambassadors/packet`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ city: "nyc", appId: "friends", campaignId, sequenceNumber: 1 }),
    });
    expect(ambRes.status).toBe(201);
    const ambJson = (await ambRes.json()) as { ok: boolean; packet: { batchCode: string; referralUrl: string } };
    expect(ambJson.ok).toBe(true);
    expect(ambJson.packet.batchCode).toContain("NYC-AMB-FRIENDS");

    const promoteRes = await fetch(`${server.url}/api/intake/${encodeURIComponent(lumaJson.intakeCandidateId ?? "")}/promote`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        deliver: true,
        recipientAddress: "guest.warm@example.com",
        dryRun: true,
        valueDelivered: true,
        explicitPositiveSignal: true,
        includeAgentSkillUrl: true,
      }),
    });
    expect(promoteRes.status).toBe(200);
    const promoteJson = (await promoteRes.json()) as { allowed: boolean; dualOnboardingText?: string; delivery?: { ok: boolean } };
    expect(promoteJson.allowed).toBe(true);
    expect(promoteJson.dualOnboardingText).toContain("SKILL.md");
    expect(promoteJson.delivery?.ok).toBe(true);

    const proofTask = await store.createTask({
      campaignId,
      tier: 3,
      taskKind: "event_activation",
      city: "nyc",
      title: "Launch dinner host shift",
      briefText: "Host verified adult launch table in Williamsburg.",
      vendorChannel: "rentahuman",
      assigneeHumanId: worker.id,
      assigneeAgeYears: 26,
      amountCents: 0,
      payoutRail: "none",
      status: "shift_active",
    });
    const proofRes = await fetch(`${server.url}/api/proofs`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        taskId: proofTask.id,
        proofKind: "event_checkin",
        evidenceUrl: "https://evidence.example.com/checkin-1.jpg",
        checkinMediaHashes: ["sha256:unique-checkin-hash-wave3"],
        qrScansCount: 6,
        verifiedSignupsCount: 3,
        ftcDisclosed: true,
        geoTimeValid: true,
        likenessReleaseOk: true,
        proposeMemberIntake: true,
        intakeTargetApp: "friends",
      }),
    });
    expect(proofRes.status).toBe(201);
    const proofJson = (await proofRes.json()) as { approved: boolean; workerToMemberIntake?: { eligible: boolean; candidateId?: string | null } };
    expect(proofJson.approved).toBe(true);
    expect(proofJson.workerToMemberIntake?.eligible).toBe(true);
    expect(proofJson.workerToMemberIntake?.candidateId).toBeTruthy();
  });
});
