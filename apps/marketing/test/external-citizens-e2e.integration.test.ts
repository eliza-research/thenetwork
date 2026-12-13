import { createHmac } from "node:crypto";
import { afterEach, describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { startMockServices, type MockServicesServer } from "../../../packages/mock-services/src/index.ts";
import {
  parseWorkEmailWebhookEvent,
  workEmailTransportFromEnv,
} from "../../../packages/network/service/work-comms.ts";
import { createApolloEnrichmentAdapter } from "../src/adapters/apollo.ts";
import { classifyPolledGmailMessage } from "../src/adapters/gmail-draft.ts";
import { SocialAdapterRegistry } from "../src/adapters/social.ts";
import { discoverCityLeads } from "../src/discovery.ts";
import { classifyInboundMessage } from "../src/inbound-classifier.ts";
import { MockNetworkCoreBridge } from "../src/network-bridge.ts";
import { evaluatePlatformHealth } from "../src/platform-playbooks.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";

describe("External Citizens E2E — Marketing & Recruiting Emulation + Edge Cases", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn().catch(() => undefined);
    }
  });

  test("inbound classifier enforces strict precedence across all edge cases", () => {
    for (const text of ["Please do not text me after 7 pm.", "Stop emailing me before 7 am."]) {
      expect(classifyInboundMessage({ channel: "email", text }).kind).toBe("neutral");
      expect(classifyInboundMessage({ channel: "email", text, eventType: "unsubscribe" }).kind).toBe("hard_stop");
    }
    expect(classifyInboundMessage({ channel: "email", text: "Thanks. STOP please. Have a nice day." }).kind).toBe("hard_stop");
    for (const eventType of ["unsubscribe", undefined]) {
      for (const text of ["STOP. My mailbox is full.", "Please unsubscribe me. I get a mailbox full warning every day."]) {
        expect(classifyInboundMessage({ channel: "email", eventType, text }).kind).toBe("hard_stop");
      }
    }
    const underageAndStop = classifyInboundMessage({
      channel: "email",
      subject: "Re: Invite",
      text: "I'm 16, please stop emailing me.",
    });
    expect(underageAndStop.kind).toBe("underage");
    expect(underageAndStop.isMinor).toBe(true);

    const oooClean = classifyInboundMessage({
      channel: "email",
      subject: "Auto-reply: Out of Office",
      text: "I am away from the office until Monday.",
    });
    expect(oooClean.kind).toBe("ooo");
    expect(oooClean.isOoo).toBe(true);
    expect(oooClean.isHardStop).toBe(false);
    expect(oooClean.isPositive).toBe(false);

    const oooStopTrap = classifyInboundMessage({
      channel: "email",
      subject: "Automatic reply: Out of Office",
      text: "I am out of office, reply STOP if urgent.",
    });
    expect(oooStopTrap.kind).toBe("ooo");
    expect(oooStopTrap.isHardStop).toBe(false);

    const oooHeader = classifyInboundMessage({
      channel: "email",
      subject: "Re: Coffee?",
      text: "Back Monday. Unsubscribe from automated updates.",
      headers: { "Auto-Submitted": "auto-replied" },
    });
    expect(oooHeader.kind).toBe("ooo");
    expect(oooHeader.isHardStop).toBe(false);

    const softBounce = classifyInboundMessage({
      channel: "gmail_local",
      subject: "Delivery incomplete",
      text: "Delivery incomplete — mailbox temporarily full (4.2.2).",
    });
    expect(softBounce.kind).toBe("soft_bounce");
    expect(softBounce.isSoftBounce).toBe(true);
    expect(softBounce.isHardBounce).toBe(false);

    const hardBounce = classifyInboundMessage({
      channel: "email",
      eventType: "email.bounced",
      dsnCode: "5.1.1",
      text: "550 5.1.1 User unknown",
    });
    expect(hardBounce.kind).toBe("hard_bounce");
    expect(hardBounce.isHardBounce).toBe(true);

    const softDecline = classifyInboundMessage({
      channel: "email",
      text: "Not interested, thanks.",
    });
    expect(softDecline.kind).toBe("soft_decline");
    expect(softDecline.isSoftDecline).toBe(true);
    expect(softDecline.isHardStop).toBe(false);

    const objection = classifyInboundMessage({
      channel: "email",
      text: "Is this AI? How did you get my email?",
    });
    expect(objection.kind).toBe("objection");
    expect(objection.isObjection).toBe(true);
    expect(objection.isPositive).toBe(false);

    const hardStop = classifyInboundMessage({
      channel: "email",
      text: "STOP emailing me right now, unsubscribe.",
    });
    expect(hardStop.kind).toBe("hard_stop");
    expect(hardStop.isHardStop).toBe(true);

    const hostile = classifyInboundMessage({
      channel: "social",
      eventType: "account.spam_reported",
      text: "",
    });
    expect(hostile.kind).toBe("hostile_report");
    expect(hostile.hostileOutcome).toBe("reported");

    const positive = classifyInboundMessage({
      channel: "email",
      text: "Sounds great, send me the link!",
    });
    expect(positive.kind).toBe("positive");
    expect(positive.isReadyToJoin).toBe(true);

    const gmailMinor = classifyPolledGmailMessage(
      {
        threadId: "t-minor",
        fromEmail: "teen@example.test",
        subject: "Re: Hey",
        snippet: "I am 16 years old, please unsubscribe me",
        receivedLabel: "11:00 AM",
      },
      "ops@ntwrk.local",
    );
    expect(gmailMinor.kind).toBe("underage");
    expect(gmailMinor.isMinorSignal).toBe(true);

    const gmailSoftBounce = classifyPolledGmailMessage(
      {
        threadId: "t-soft",
        fromEmail: "mailer-daemon@googlemail.com",
        subject: "Delivery incomplete",
        snippet: "There was a temporary problem delivering your message to sam@acme.test (4.2.2).",
        receivedLabel: "11:01 AM",
      },
      "ops@ntwrk.local",
    );
    expect(gmailSoftBounce.kind).toBe("soft_bounce");

    const gmailOooTrap = classifyPolledGmailMessage(
      {
        threadId: "t-ooo",
        fromEmail: "alex@acme.test",
        subject: "Out of Office AutoReply",
        snippet: "I am out of office, reply STOP if urgent.",
        receivedLabel: "11:02 AM",
      },
      "ops@ntwrk.local",
    );
    expect(gmailOooTrap.kind).toBe("ooo");
  });

  test("work-email webhook parser & dev loopback mock auto-resolution work cleanly", () => {
    const clock = new SimClock(Date.parse("2026-12-01T15:00:00.000Z"));
    const transport = workEmailTransportFromEnv(
      {
        PLATFORM_ENV: "dev",
        MOCK_SERVICES_URL: "http://127.0.0.1:45555",
      },
      clock,
    );
    expect(transport).toBeDefined();

    const prodTransport = workEmailTransportFromEnv(
      {
        PLATFORM_ENV: "production",
        MOCK_SERVICES_URL: "http://127.0.0.1:45555",
      },
      clock,
    );
    expect(prodTransport).toBeUndefined();

    expect(
      parseWorkEmailWebhookEvent({
        type: "email.ooo",
        data: { from: "ceo@acme.test", text: "I am out of office, reply STOP if urgent." },
      })?.kind,
    ).toBe("ooo");
    expect(
      parseWorkEmailWebhookEvent({
        type: "email.soft_bounced",
        data: { email: "cto@acme.test", bounce_type: "soft", dsn_code: "4.2.2" },
      })?.kind,
    ).toBe("soft_bounce");
    expect(
      parseWorkEmailWebhookEvent({
        type: "email.bounced",
        data: { email: "bad@acme.test", opportunityId: "opp-1" },
      })?.kind,
    ).toBe("hard_bounce");
    expect(
      parseWorkEmailWebhookEvent({
        type: "email.replied",
        data: { from: "founder@acme.test", text: "I'm 16yo and in high school." },
      })?.kind,
    ).toBe("underage");
  });

  test("full live loopback server: shared mock attach, citizens proxy, LinkedIn -> Apollo -> Email -> webhooks -> Dub -> rolling-20 breaker", async () => {
    const clock = new SimClock(Date.parse("2026-12-02T17:00:00.000Z"));
    const mock: MockServicesServer = await startMockServices({
      hostname: "127.0.0.1",
      port: 0,
      seed: 19,
      startMs: clock.now(),
    });
    cleanups.push(() => mock.stop(true));

    const store = new MemoryMarketingStore({ clock });
    const webhookSecret = "e2e-citizens-webhook-secret";
    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      emulate: true,
      mockBaseUrl: mock.url,
      env: {
        ...process.env,
        MARKETING_ENV: "development",
        MOCK_SERVICES_URL: mock.url,
        MARKETING_MOCK_BASE_URL: mock.url,
        MARKETING_WEBHOOK_SECRET: webhookSecret,
        RESEND_WEBHOOK_SECRET: webhookSecret,
        PLATFORM_HASH_KEY: "e2e-citizens-hash-key",
      },
    });
    cleanups.push(() => srv.stop());

    expect(srv.mockBaseUrl).toBe(mock.url);

    const authHeaders = {
      Authorization: `Bearer ${srv.token}`,
      "Content-Type": "application/json",
    };

    const citizensResp = await fetch(`${srv.url}/api/emulators/citizens?city=nyc`, {
      headers: authHeaders,
    });
    expect(citizensResp.status).toBe(200);
    const citizensBody = (await citizensResp.json()) as {
      ok: boolean;
      citizens: Array<{
        citizenId: string;
        name: string;
        city: string;
        archetype: string;
        identities: {
          email?: string;
          emailStatus?: string;
          linkedinHandle?: string;
          linkedinUrl?: string;
        };
      }>;
    };
    expect(citizensBody.ok).toBe(true);
    expect(citizensBody.citizens.length).toBeGreaterThan(5);

    const campaign = await store.createCampaign({
      slug: "e2e-nyc-citizens",
      name: "E2E NYC Citizens",
      city: "nyc",
      appId: "peon",
      status: "active",
      monthlyBudgetCents: 200_000,
      dailyCapCents: 50_000,
      maxTaskCents: 20_000,
      riskDial: "balanced",
      billingArmed: true,
    });

    const emailArm = await store.upsertBanditArm({
      campaignId: campaign.id,
      armKey: "cold_email:money_work",
      label: "Email Money/Work",
      track: "cold_email",
      desireLane: "money_work",
      alpha: 2,
      beta: 2,
      weight: 0.5,
      status: "active",
      stopEvents: 0,
      totalContacts: 10,
      signups: 2,
      spendCents: 500,
    });
    const linkedinArm = await store.upsertBanditArm({
      campaignId: campaign.id,
      armKey: "social_organic:money_work",
      label: "LinkedIn Money/Work",
      track: "social_organic",
      desireLane: "money_work",
      alpha: 2,
      beta: 2,
      weight: 0.5,
      status: "active",
      stopEvents: 0,
      totalContacts: 10,
      signups: 2,
      spendCents: 500,
    });

    const targetCitizen =
      citizensBody.citizens.find((c) => c.archetype === "enthusiastic_responder") ??
      citizensBody.citizens.find((c) => c.identities.emailStatus === "verified")!;
    expect(targetCitizen).toBeDefined();

    const liDispatchRes = await fetch(`${srv.url}/api/playbooks/dispatch`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        platform: "linkedin",
        campaignId: campaign.id,
        city: "nyc",
        contactIdentifier: targetCitizen.identities.linkedinHandle ?? targetCitizen.citizenId,
        identifierKind: "handle",
        interactionKind: "connection_note",
        bodyText: `Hi ${targetCitizen.name.split(/\s+/)[0]} — saw your NYC launch, would love to connect.`,
        isCold: true,
        dryRun: false,
      }),
    });
    expect(liDispatchRes.status).toBe(200);
    const liDispatchJson = (await liDispatchRes.json()) as { ok: boolean; allowed: boolean };
    expect(liDispatchJson.allowed).toBe(true);

    const socialAdapter = new SocialAdapterRegistry({
      env: { MARKETING_ENV: "dev", MARKETING_MOCK_BASE_URL: mock.url, MOCK_SERVICES_URL: mock.url },
      clock,
    });
    const invList = await socialAdapter.listInvitations();
    expect(invList.ok).toBe(true);
    expect(invList.invitations.length).toBeGreaterThanOrEqual(1);

    const igDraftRes = await fetch(`${srv.url}/api/playbooks/instagram/draft`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        city: "nyc",
        recipientName: "Maya",
        specificContext: "Loved your Brooklyn supper club post",
      }),
    });
    expect(igDraftRes.status).toBe(200);

    const hingeFeed = await socialAdapter.fetchDatingFeed("hinge", { city: "nyc", limit: 3 });
    const hingeProfileId =
      typeof hingeFeed.profiles[0]?.id === "string"
        ? hingeFeed.profiles[0].id
        : typeof hingeFeed.profiles[0]?.profileId === "string"
          ? hingeFeed.profiles[0].profileId
          : "hinge-profile-1";
    const hingeDispatchRes = await fetch(`${srv.url}/api/playbooks/dispatch`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        platform: "hinge",
        campaignId: campaign.id,
        city: "nyc",
        contactIdentifier: hingeProfileId,
        identifierKind: "handle",
        interactionKind: "prompt_comment",
        recipientName: "Claire",
        specificContext: "Loved your West Village coffee spot rec",
        isCold: true,
        dryRun: false,
      }),
    });
    const hingeDispatchJson = (await hingeDispatchRes.json()) as Record<string, unknown>;
    expect(hingeDispatchRes.status, JSON.stringify(hingeDispatchJson)).toBe(200);

    const discoveryRes = await discoverCityLeads({
      city: "nyc",
      clock,
      includeSources: ["linkedin", "yc", "dating", "apollo_search"],
      limitPerSource: 5,
      env: { MARKETING_ENV: "dev", MARKETING_MOCK_BASE_URL: mock.url, MOCK_SERVICES_URL: mock.url },
    });
    expect(discoveryRes.leads.length).toBeGreaterThan(0);

    const apollo = createApolloEnrichmentAdapter({
      store,
      clock,
      env: {
        MARKETING_ENV: "dev",
        MARKETING_MOCK_BASE_URL: mock.url,
        MOCK_SERVICES_URL: mock.url,
        PLATFORM_HASH_KEY: "e2e-citizens-hash-key",
      },
      bridge: new MockNetworkCoreBridge({ clock, mockBaseUrl: mock.url }),
    });
    const catchAllCitizen = citizensBody.citizens.find((c) => c.identities.emailStatus === "catch_all");
    if (catchAllCitizen) {
      const enrichedCatchAll = await apollo.enrichPerson({
        campaignId: campaign.id,
        city: "nyc",
        linkedinUrl: catchAllCitizen.identities.linkedinUrl,
      });
      expect(enrichedCatchAll.person?.verifiedWorkEmail).toBe(false);
    }

    const vip = await store.createVipProspect({
      campaignId: campaign.id,
      city: "nyc",
      name: targetCitizen.name,
      archetype: "startup_founder",
      organization: "Acme",
      publicSource: "linkedin",
      sourceUrl: targetCitizen.identities.linkedinUrl ?? null,
      prestigeScore: 88,
      contactEmail: targetCitizen.identities.email ?? "positive@acme.test",
      inviteDraft: "Quick intro",
      status: "invited",
    });

    const sign = (raw: string) =>
      createHmac("sha256", webhookSecret).update(raw, "utf8").digest("hex");

    const oooBody = JSON.stringify({
      type: "email.replied",
      data: {
        from: vip.contactEmail,
        subject: "Automatic reply: Out of Office",
        text: "I am out of office, reply STOP if urgent.",
      },
    });
    const oooResp = await fetch(`${srv.url}/api/webhooks/email/resend`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-webhook-signature": sign(oooBody) },
      body: oooBody,
    });
    expect(oooResp.status).toBe(200);
    expect((await store.getVipProspect(vip.id))?.status).toBe("invited");

    const softBounceBody = JSON.stringify({
      type: "email.soft_bounced",
      data: {
        email: vip.contactEmail,
        bounce_type: "soft",
        dsn_code: "4.2.2",
        text: "Delivery incomplete",
      },
    });
    const softResp = await fetch(`${srv.url}/api/webhooks/email/resend`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-webhook-signature": sign(softBounceBody) },
      body: softBounceBody,
    });
    expect(softResp.status).toBe(200);
    expect(srv.compliance.isContactSuppressedValue({ kind: "email", value: vip.contactEmail! }).suppressed).toBe(false);

    const posBody = JSON.stringify({
      type: "email.replied",
      campaignId: campaign.id,
      data: {
        from: vip.contactEmail,
        subject: "Re: Intro",
        text: "Sounds great, send me the link!",
        campaignId: campaign.id,
      },
    });
    const posResp = await fetch(`${srv.url}/api/webhooks/email/resend`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-webhook-signature": sign(posBody) },
      body: posBody,
    });
    expect(posResp.status).toBe(200);
    expect((await store.getVipProspect(vip.id))?.status).toBe("replied");
    const candidates = await store.listIntakeCandidates({ campaignId: campaign.id, limit: 20 });
    expect(candidates.length).toBeGreaterThanOrEqual(1);

    const stopBody = JSON.stringify({
      event: "stop",
      campaignId: campaign.id,
      from_handle: "stop-user-li",
      text: "STOP",
    });
    const stopResp = await fetch(`${srv.url}/api/webhooks/social/linkedin`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-webhook-signature": sign(stopBody) },
      body: stopBody,
    });
    expect(stopResp.status).toBe(200);
    const updatedArms = await store.listBanditArms(campaign.id);
    const liArmAfter = updatedArms.find((a) => a.id === linkedinArm.id);
    const emailArmAfter = updatedArms.find((a) => a.id === emailArm.id);
    expect(liArmAfter?.stopEvents).toBe(1);
    expect(emailArmAfter?.stopEvents).toBe(0);

    for (let i = 0; i < 4; i += 1) {
      const spamPayload = JSON.stringify({
        event: "account.spam_reported",
        campaignId: campaign.id,
        from_handle: `hostile-reporter-${i}`,
        text: "",
      });
      const spamRes = await fetch(`${srv.url}/api/webhooks/social/linkedin`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-webhook-signature": sign(spamPayload) },
        body: spamPayload,
      });
      expect(spamRes.status).toBe(200);
    }
    const liInteractions = await store.listPlatformInteractions({
      platform: "linkedin",
      campaignId: campaign.id,
      limit: 50,
    });
    const health = evaluatePlatformHealth("linkedin", liInteractions, clock.now());
    expect(health.status).toBe("suspended");

    const tickResp = await fetch(`${srv.url}/api/emulators/citizens/tick`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ advanceMs: 3_600_000 }),
    });
    expect(tickResp.status).toBe(200);
  });
});
