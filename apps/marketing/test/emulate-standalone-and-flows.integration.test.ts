import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { MarketingComplianceRuntime } from "../src/compliance-runtime.ts";
import { DeviceBridge } from "../src/devices/bridge.ts";
import { createMarketingServer, seedNycLaunch } from "../src/server.ts";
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
  });
});
