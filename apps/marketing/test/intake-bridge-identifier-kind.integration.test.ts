import { createHmac } from "node:crypto";
import { describe, expect, onTestFinished, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../../packages/platform/test/pg.ts";
import {
  createIntakeBridge,
  promoteAndDeliverCandidate,
  scoreLumaRsvpCandidate,
} from "../src/intake-bridge.ts";
import { dispatchPlatformTouch } from "../src/platform-playbooks.ts";
import { keyedContactHash } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore, PgMarketingStore, type MarketingStore } from "../src/store.ts";

function signWebhookSha256(secret: string, rawBody: string): string {
  return createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

function signTwilioWebhook(secret: string, requestUrl: string, params: Record<string, string>): string {
  let payload = requestUrl;
  for (const key of Object.keys(params).sort()) {
    payload += key + (params[key] ?? "");
  }
  return createHmac("sha1", secret).update(payload, "utf8").digest("base64");
}

const HIGH_SIGNAL_REPLY =
  "Staff distributed systems engineer in Brooklyn — loved the SoHo hardware dinner and confirmed for Thursday at 7pm. How do I stay in the loop for future intros?";

describe("IntakeBridge contactIdentifier kind inference and canonical suppression enforcement", () => {
  test("enforces social STOP suppressions for @handle, platform:@handle, and LinkedIn profile URLs over live HTTP + Postgres 16", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-07T18:00:00.000Z"));
    const hashKey = "intake-idkind-pg-hash-key-32bytes!";
    const webhookSecret = "intake-idkind-webhook-secret-32b!";
    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "development",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_WEBHOOK_SECRET: webhookSecret,
      TWILIO_AUTH_TOKEN: webhookSecret,
    };

    let store: MarketingStore;
    if (pgAvailable) {
      const dbUrl = await migratedDb("intake_idkind_social");
      onTestFinished(() => dropDb(dbUrl));
      store = new PgMarketingStore(dbUrl, { clock, hashKey });
      onTestFinished(() => store.close());
    } else {
      store = new MemoryMarketingStore({ clock, hashKey });
    }

    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
    });
    onTestFinished(() => srv.stop());

    const authHeaders = {
      Authorization: `Bearer ${srv.token}`,
      "Content-Type": "application/json",
    };

    const campRes = await fetch(`${srv.url}/api/campaigns`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        slug: "nyc-intake-social-stop",
        name: "NYC Intake Social Stop",
        city: "nyc",
        appId: "ntwrk",
        monthlyBudgetCents: 100_000,
        dailyCapCents: 20_000,
        maxTaskCents: 5_000,
        status: "active",
      }),
    });
    expect(campRes.status).toBe(201);
    const { campaign } = (await campRes.json()) as { campaign: { id: string } };

    // 1. Social STOP webhooks arrive on X, Instagram (dotted handle), and LinkedIn
    for (const [platform, fromHandle] of [
      ["x", "@maya_chen"],
      ["instagram", "maya.chen"],
      ["linkedin", "maya-chen"],
    ] as const) {
      const rawStop = JSON.stringify({
        event: "stop",
        campaignId: campaign.id,
        from_handle: fromHandle,
        text: "STOP",
      });
      const stopRes = await fetch(`${srv.url}/api/webhooks/social/${platform}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-webhook-signature": signWebhookSha256(webhookSecret, rawStop),
        },
        body: rawStop,
      });
      expect(stopRes.status).toBe(200);
    }

    // 2. Subsequent POST /api/intake/score without identifierKind MUST classify handles as "handle"
    //    (not "email"), hit marketing.contact_suppression, and block POST /api/intake/:id/promote.
    for (const { sourcePlatform, contactIdentifier, expectedBareHandle } of [
      { sourcePlatform: "x", contactIdentifier: "@maya_chen", expectedBareHandle: "maya_chen" },
      { sourcePlatform: "instagram", contactIdentifier: "instagram:@maya.chen", expectedBareHandle: "maya.chen" },
      {
        sourcePlatform: "linkedin",
        contactIdentifier: "https://www.linkedin.com/in/maya-chen/",
        expectedBareHandle: "maya-chen",
      },
    ]) {
      const scoreRes = await fetch(`${srv.url}/api/intake/score`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          campaignId: campaign.id,
          city: "nyc",
          targetAppId: "ntwrk",
          sourcePlatform,
          contactIdentifier,
          statedAge: 29,
          replyOrBioText: HIGH_SIGNAL_REPLY,
          tier1PublicProof: true,
          attendedIrlEvent: true,
          confirmedTimeWithin24h: true,
          memberOrAnchorVouched: true,
          valueDelivered: true,
          explicitPositiveSignal: true,
        }),
      });
      expect(scoreRes.status).toBe(200);
      const scored = (await scoreRes.json()) as {
        qualified: boolean;
        recommendedStatus: string;
        candidate: { id: string; status: string; contactHash: string };
      };
      expect(scored.candidate.contactHash).toBe(keyedContactHash("handle", expectedBareHandle, env));
      expect(scored.recommendedStatus).toBe("suppressed");
      expect(scored.qualified).toBe(false);
      expect(scored.candidate.status).toBe("suppressed");

      const promoteRes = await fetch(`${srv.url}/api/intake/${encodeURIComponent(scored.candidate.id)}/promote`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          recipientName: "Maya",
          valueDelivered: true,
          explicitPositiveSignal: true,
        }),
      });
      expect(promoteRes.status).toBe(403);
      const promoted = (await promoteRes.json()) as { allowed: boolean; inviteText: string | null };
      expect(promoted.allowed).toBe(false);
      expect(promoted.inviteText).toBeNull();
    }

    // 3. Pre-existing raw-digest suppressions stored under old misclassified digests
    //    (email:@prior_handle, handle:+1415..., raw trailing-slash LinkedIn URL) remain honored.
    for (const [legacyKind, legacyRaw] of [
      ["email", "@legacy_stopped_handle"],
      ["handle", "+14155550188"],
      ["handle", "https://www.linkedin.com/in/legacy-li/"],
    ] as const) {
      await store.recordContactSuppression({
        contactHash: keyedContactHash(legacyKind, legacyRaw, env)!,
        reason: "intake_opt_out",
        sourceChannel: "luma",
        isMinor: false,
      });
    }
    for (const legacyIdentifier of [
      "@legacy_stopped_handle",
      "+14155550188",
      "https://www.linkedin.com/in/legacy-li/",
    ]) {
      const legacyRes = await fetch(`${srv.url}/api/intake/score`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          campaignId: campaign.id,
          city: "nyc",
          targetAppId: "ntwrk",
          sourcePlatform: "luma",
          contactIdentifier: legacyIdentifier,
          statedAge: 30,
          replyOrBioText: HIGH_SIGNAL_REPLY,
          tier1PublicProof: true,
          attendedIrlEvent: true,
          confirmedTimeWithin24h: true,
          memberOrAnchorVouched: true,
          valueDelivered: true,
          explicitPositiveSignal: true,
        }),
      });
      expect(legacyRes.status).toBe(200);
      const legacyScored = (await legacyRes.json()) as {
        qualified: boolean;
        recommendedStatus: string;
        candidate: { id: string; status: string };
      };
      expect(legacyScored.recommendedStatus).toBe("suppressed");
      expect(legacyScored.qualified).toBe(false);
      expect(legacyScored.candidate.status).toBe("suppressed");
    }
  });

  test("enforces Twilio SMS STOP and minor phone/handle suppressions without explicit identifierKind over live HTTP + Postgres 16", async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(Date.parse("2026-12-07T18:30:00.000Z"));
    const hashKey = "intake-idkind-phone-hash-32bytes!";
    const webhookSecret = "intake-idkind-twilio-secret-32b!!";
    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "development",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_WEBHOOK_SECRET: webhookSecret,
      TWILIO_AUTH_TOKEN: webhookSecret,
    };

    let dbUrl: string | null = null;
    let store: MarketingStore;
    if (pgAvailable) {
      dbUrl = await migratedDb("intake_idkind_phone");
      onTestFinished(() => dropDb(dbUrl!));
      store = new PgMarketingStore(dbUrl, { clock, hashKey });
      onTestFinished(() => store.close());
    } else {
      store = new MemoryMarketingStore({ clock, hashKey });
    }

    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      env,
    });
    onTestFinished(() => srv.stop());

    const authHeaders = {
      Authorization: `Bearer ${srv.token}`,
      "Content-Type": "application/json",
    };

    const campRes = await fetch(`${srv.url}/api/campaigns`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        slug: "nyc-intake-phone-stop",
        name: "NYC Intake Phone Stop",
        city: "nyc",
        appId: "ntwrk",
        monthlyBudgetCents: 100_000,
        dailyCapCents: 20_000,
        maxTaskCents: 5_000,
        status: "active",
      }),
    });
    expect(campRes.status).toBe(201);
    const { campaign } = (await campRes.json()) as { campaign: { id: string } };

    // 1. Prospect texts STOP to /api/webhooks/twilio from +14155550199
    const twilioUrl = `${srv.url}/api/webhooks/twilio`;
    const twilioParams = {
      MessageSid: "SM_intake_phone_stop_1",
      From: "+14155550199",
      Body: "STOP",
    };
    const twilioRes = await fetch(twilioUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "x-twilio-signature": signTwilioWebhook(webhookSecret, twilioUrl, twilioParams),
      },
      body: new URLSearchParams(twilioParams).toString(),
    });
    expect(twilioRes.status).toBe(200);

    // Scoring formatted or E.164 phone without identifierKind must hit the phone suppression
    const phoneScoreRes = await fetch(`${srv.url}/api/intake/score`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        campaignId: campaign.id,
        city: "nyc",
        targetAppId: "ntwrk",
        sourcePlatform: "partiful",
        contactIdentifier: "+1 (415) 555-0199",
        statedAge: 30,
        replyOrBioText: HIGH_SIGNAL_REPLY,
        tier1PublicProof: true,
        attendedIrlEvent: true,
        confirmedTimeWithin24h: true,
        memberOrAnchorVouched: true,
        valueDelivered: true,
        explicitPositiveSignal: true,
      }),
    });
    expect(phoneScoreRes.status).toBe(200);
    const phoneScored = (await phoneScoreRes.json()) as {
      qualified: boolean;
      recommendedStatus: string;
      candidate: { id: string; contactHash: string; status: string };
    };
    expect(phoneScored.candidate.contactHash).toBe(keyedContactHash("phone", "+14155550199", env));
    expect(phoneScored.recommendedStatus).toBe("suppressed");
    expect(phoneScored.qualified).toBe(false);

    const phonePromoteRes = await fetch(
      `${srv.url}/api/intake/${encodeURIComponent(phoneScored.candidate.id)}/promote`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ recipientName: "Alex", valueDelivered: true, explicitPositiveSignal: true }),
      },
    );
    expect(phonePromoteRes.status).toBe(403);

    // 2. Minor phone disclosure without identifierKind persists phone hash + worker_phone_hash
    const minorPhone = "+14155550177";
    const minorPhoneHash = keyedContactHash("phone", minorPhone, env)!;
    const minorPhoneRes = await fetch(`${srv.url}/api/intake/score`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        campaignId: campaign.id,
        city: "nyc",
        targetAppId: "friendship",
        sourcePlatform: "luma",
        contactIdentifier: minorPhone,
        statedAge: 16,
        replyOrBioText: "Building a Brooklyn robotics club project this Saturday.",
      }),
    });
    expect(minorPhoneRes.status).toBe(403);
    expect(await store.isContactSuppressed(minorPhoneHash)).toMatchObject({
      isMinor: true,
      reason: "intake_minor_signal",
    });
    if (dbUrl) {
      const sql = new SQL({ url: dbUrl, max: 1, idleTimeout: 5 });
      onTestFinished(() => sql.close());
      const rows = await sql<Array<{ is_minor: boolean; worker_phone_hash: string | null }>>`
        select is_minor, worker_phone_hash
        from marketing.contact_suppression
        where contact_hash = ${minorPhoneHash}
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.is_minor).toBe(true);
      expect(typeof rows[0]?.worker_phone_hash).toBe("string");
      expect((rows[0]?.worker_phone_hash ?? "").length).toBeGreaterThan(10);
    }

    // 3. Minor @handle disclosure without identifierKind suppresses bare + platform-qualified handle hashes
    const minorHandleRes = await fetch(`${srv.url}/api/intake/score`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        campaignId: campaign.id,
        city: "nyc",
        targetAppId: "friendship",
        sourcePlatform: "x",
        contactIdentifier: "@teen_handle",
        statedAge: 16,
        replyOrBioText: "High school sophomore in Brooklyn.",
      }),
    });
    expect(minorHandleRes.status).toBe(403);
    expect(await store.isContactSuppressed(keyedContactHash("handle", "teen_handle", env)!)).toMatchObject({
      isMinor: true,
      reason: "intake_minor_signal",
    });
    const blockedTouch = await dispatchPlatformTouch({
      store,
      env,
      clock,
      campaignId: campaign.id,
      platform: "x",
      city: "nyc",
      interactionKind: "public_reply",
      contactIdentifier: "x:@teen_handle",
      bodyText: "Hey, saw your Brooklyn post — happy to share a local coffee rec.",
      dryRun: true,
    });
    expect(blockedTouch.allowed).toBe(false);

    // 4. Positive controls: real email and alphanumeric ID with 10 digits classify as email and handle
    for (const [id, expectedHash] of [
      ["elena.builder@acme.io", keyedContactHash("email", "elena.builder@acme.io", env)!],
      ["gst_2125550199", keyedContactHash("handle", "gst_2125550199", env)!],
    ] as const) {
      const okRes = await fetch(`${srv.url}/api/intake/score`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          campaignId: campaign.id,
          city: "nyc",
          targetAppId: "ntwrk",
          sourcePlatform: "luma",
          contactIdentifier: id,
          statedAge: 31,
          replyOrBioText: HIGH_SIGNAL_REPLY,
          verifiedWorkEmail: true,
          tier1PublicProof: true,
          attendedIrlEvent: true,
          confirmedTimeWithin24h: true,
          memberOrAnchorVouched: true,
          valueDelivered: true,
          explicitPositiveSignal: true,
        }),
      });
      expect(okRes.status).toBe(200);
      const okScored = (await okRes.json()) as {
        qualified: boolean;
        candidate: { id: string; contactHash: string };
      };
      expect(okScored.qualified).toBe(true);
      expect(okScored.candidate.contactHash).toBe(expectedHash);
    }
  });

  test("scoreLumaRsvpCandidate and promoteAndDeliverCandidate do not treat @handle as a verified email or Gmail recipient", async () => {
    const clock = new SimClock(Date.parse("2026-12-07T19:00:00.000Z"));
    const hashKey = "intake-luma-deliver-hash-32bytes!";
    const env = { MARKETING_ENV: "development", PLATFORM_HASH_KEY: hashKey };
    const store = new MemoryMarketingStore({ clock, hashKey });
    const campaign = await store.createCampaign({
      slug: "nyc-luma-handle",
      name: "NYC Luma Handle",
      city: "nyc",
      appId: "friendship",
      monthlyBudgetCents: 50_000,
      dailyCapCents: 10_000,
      maxTaskCents: 5_000,
      status: "active",
    });
    const intake = createIntakeBridge({ store, clock, env });

    await store.recordContactSuppression({
      contactHash: keyedContactHash("handle", "stopped_rsvp", env)!,
      reason: "social_stop_webhook",
      sourceChannel: "x",
      isMinor: false,
    });

    const suppressedRsvp = await scoreLumaRsvpCandidate(intake, {
      campaignId: campaign.id,
      city: "nyc",
      targetAppId: "friendship",
      contactIdentifier: "@stopped_rsvp",
      statedAge: 28,
      eventTitle: "SoHo Supper Club",
      rsvpNote: "Loved meeting everyone at dinner in SoHo — count me in for Thursday!",
      checkedIn: true,
      explicitPositiveSignal: true,
    });
    expect(suppressedRsvp.candidate?.contactHash).toBe(keyedContactHash("handle", "stopped_rsvp", env));
    expect(suppressedRsvp.breakdown.proofOfWorkAnchoring).toBe(10);
    expect(suppressedRsvp.recommendedStatus).toBe("suppressed");
    expect(suppressedRsvp.qualified).toBe(false);

    const activeCandidate = await intake.scoreAndRecordCandidate({
      campaignId: campaign.id,
      city: "nyc",
      targetAppId: "friendship",
      sourcePlatform: "x",
      contactIdentifier: "@ok_builder",
      statedAge: 29,
      replyOrBioText: HIGH_SIGNAL_REPLY,
      tier1PublicProof: true,
      attendedIrlEvent: true,
      confirmedTimeWithin24h: true,
      memberOrAnchorVouched: true,
      valueDelivered: true,
      explicitPositiveSignal: true,
    });
    expect(activeCandidate.qualified).toBe(true);

    const gmailCalls: string[] = [];
    const socialCalls: Array<{ platform: string; recipientHandle: string }> = [];
    const delivered = await promoteAndDeliverCandidate(intake, activeCandidate.candidate!.id, {
      recipientName: "Maya",
      recipientAddress: "@ok_builder",
      dryRun: false,
      gmailLocal: {
        dispatch: (req) => {
          gmailCalls.push(req.to);
          return Promise.resolve({ ok: true, externalRef: "gmail-unexpected" });
        },
      },
      socialDispatch: (req) => {
        socialCalls.push({ platform: req.platform, recipientHandle: req.recipientHandle });
        return Promise.resolve({ ok: true, externalRef: "social-dm-1" });
      },
    });
    expect(delivered.allowed).toBe(true);
    expect(gmailCalls).toEqual([]);
    expect(socialCalls).toEqual([{ platform: "x", recipientHandle: "@ok_builder" }]);
    expect(delivered.delivery).toMatchObject({
      ok: true,
      mode: "social",
      externalRef: "social-dm-1",
    });
  });
});
