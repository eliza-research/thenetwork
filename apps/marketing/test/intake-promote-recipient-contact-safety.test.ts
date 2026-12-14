import { createHmac } from "node:crypto";
import { describe, expect, onTestFinished, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import {
  createIntakeBridge,
  promoteAndDeliverCandidate,
} from "../src/intake-bridge.ts";
import { MockNetworkCoreBridge } from "../src/network-bridge.ts";
import { keyedContactHash } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";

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

describe("IntakeBridge promoteCandidate and promoteAndDeliverCandidate recipient & human contact safety", () => {
  test("POST /api/intake/:id/promote refuses delivery and preserves inviteAttempts when recipientAddress opted out via email or SMS webhook", async () => {
    const clock = new SimClock(Date.parse("2026-12-12T18:00:00.000Z"));
    const hashKey = "intake-promote-safety-hash-32byt";
    const webhookSecret = "intake-promote-webhook-sec-32byt";
    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "development",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_WEBHOOK_SECRET: webhookSecret,
      RESEND_WEBHOOK_SECRET: webhookSecret,
      TWILIO_AUTH_TOKEN: webhookSecret,
    };
    const store = new MemoryMarketingStore({ clock, hashKey });
    const bridge = new MockNetworkCoreBridge({ clock, env });
    const srv = await createMarketingServer({
      store,
      bridge,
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
        slug: "nyc-intake-recipient-safety",
        name: "NYC Intake Recipient Safety",
        city: "nyc",
        appId: "friends",
        monthlyBudgetCents: 100_000,
        dailyCapCents: 20_000,
        maxTaskCents: 5_000,
        status: "active",
      }),
    });
    expect(campRes.status).toBe(201);
    const { campaign } = (await campRes.json()) as { campaign: { id: string } };

    // 1. Capture candidate on X under @maya_chen while clean.
    const scoreRes = await fetch(`${srv.url}/api/intake/score`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        campaignId: campaign.id,
        city: "nyc",
        targetAppId: "friends",
        sourcePlatform: "x",
        contactIdentifier: "@maya_chen",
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
      candidate: { id: string; inviteAttempts: number; status: string };
    };
    expect(scored.qualified).toBe(true);

    // 2. Recipient email opts out via Resend spam complaint webhook, and recipient phone texts STOP via Twilio.
    const resendStopBody = JSON.stringify({
      type: "email.complained",
      data: {
        email_id: "re_msg_intake_1",
        to: ["maya.optedout@acme.com"],
      },
    });
    const resendRes = await fetch(`${srv.url}/api/webhooks/email/resend`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-webhook-signature": signWebhookSha256(webhookSecret, resendStopBody),
      },
      body: resendStopBody,
    });
    expect(resendRes.status).toBe(200);

    const twilioUrl = `${srv.url}/api/webhooks/twilio`;
    const twilioParams = {
      MessageSid: "SM_intake_recipient_stop_1",
      From: "+14155550173",
      To: "+14155550100",
      Body: "STOP",
      OptOutType: "STOP",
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

    // 3. Promoting & delivering to either suppressed recipientAddress must fail closed (403) without burning inviteAttempts.
    for (const payload of [
      { deliver: true, recipientAddress: "maya.optedout@acme.com" },
      { deliver: false, recipientAddress: "maya.optedout@acme.com" },
      { deliver: true, recipientAddress: "(415) 555-0173" },
    ]) {
      const promoteRes = await fetch(`${srv.url}/api/intake/${scored.candidate.id}/promote`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify(payload),
      });
      expect(promoteRes.status).toBe(403);
      const body = (await promoteRes.json()) as {
        allowed: boolean;
        inviteText: string | null;
        delivery?: unknown;
      };
      expect(body.allowed).toBe(false);
      expect(body.inviteText).toBeNull();
      expect(body.delivery).toBeUndefined();
    }

    const storedBefore = await store.getIntakeCandidate(scored.candidate.id);
    expect(storedBefore?.inviteAttempts).toBe(0);
    expect(storedBefore?.status).toBe("qualified");

    // 4. Delivering to the clean capture handle still succeeds once.
    const cleanRes = await fetch(`${srv.url}/api/intake/${scored.candidate.id}/promote`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        deliver: true,
        recipientAddress: "@maya_chen",
      }),
    });
    expect(cleanRes.status).toBe(200);
    const cleanBody = (await cleanRes.json()) as { allowed: boolean; candidate: { inviteAttempts: number } };
    expect(cleanBody.allowed).toBe(true);
    expect(cleanBody.candidate.inviteAttempts).toBe(1);
  });

  test("promoteAndDeliverCandidate blocks social/email dispatch on platform contact_fence and canonical handle suppressions", async () => {
    const clock = new SimClock(Date.parse("2026-12-12T19:00:00.000Z"));
    const hashKey = "intake-promote-fence-hash-32byte";
    const env = { MARKETING_ENV: "development", PLATFORM_HASH_KEY: hashKey };
    const store = new MemoryMarketingStore({ clock, hashKey });
    const bridge = new MockNetworkCoreBridge({
      clock,
      env,
      stoppedContacts: ["fenced.member@acme.com"],
      minorContacts: ["@minor_on_platform"],
    });
    const intake = createIntakeBridge({ store, bridge, clock, env });

    await store.recordContactSuppression({
      contactHash: keyedContactHash("handle", "linkedin:stopped-founder", env)!,
      reason: "social_stop_webhook",
      sourceChannel: "linkedin",
      isMinor: false,
    });

    const scored = await intake.scoreAndRecordCandidate({
      city: "nyc",
      targetAppId: "ntwrk",
      sourcePlatform: "x",
      contactIdentifier: "@clean_founder",
      statedAge: 31,
      replyOrBioText: HIGH_SIGNAL_REPLY,
      tier1PublicProof: true,
      attendedIrlEvent: true,
      confirmedTimeWithin24h: true,
      memberOrAnchorVouched: true,
      valueDelivered: true,
      explicitPositiveSignal: true,
    });
    expect(scored.qualified).toBe(true);
    const candidateId = scored.candidate!.id;

    const gmailCalls: string[] = [];
    const socialCalls: string[] = [];

    for (const blockedAddr of [
      "fenced.member@acme.com",
      "@minor_on_platform",
      "https://www.linkedin.com/in/stopped-founder/",
    ]) {
      const res = await promoteAndDeliverCandidate(intake, candidateId, {
        recipientAddress: blockedAddr,
        dryRun: false,
        gmailLocal: {
          dispatch: (req) => {
            gmailCalls.push(req.to);
            return Promise.resolve({ ok: true, externalRef: "gmail-should-not-send" });
          },
        },
        socialDispatch: (req) => {
          socialCalls.push(req.recipientHandle);
          return Promise.resolve({ ok: true, externalRef: "social-should-not-send" });
        },
      });
      expect(res.allowed).toBe(false);
      expect(res.inviteText).toBeNull();
      expect(res.delivery).toBeUndefined();
    }

    expect(gmailCalls).toEqual([]);
    expect(socialCalls).toEqual([]);
    expect((await store.getIntakeCandidate(candidateId))?.inviteAttempts).toBe(0);
  });

  test("promoteCandidate enforces linked HumanPartner stop, ban, underage, and contactEmail suppression", async () => {
    const clock = new SimClock(Date.parse("2026-12-12T20:00:00.000Z"));
    const hashKey = "intake-promote-human-hash-32byte";
    const env = { MARKETING_ENV: "development", PLATFORM_HASH_KEY: hashKey };
    const store = new MemoryMarketingStore({ clock, hashKey });
    const intake = createIntakeBridge({ store, clock, env });

    for (const scenario of ["stopped", "banned", "minor", "suppressed_email"] as const) {
      const handle = `@partner_${scenario}`;
      const scored = await intake.scoreAndRecordCandidate({
        city: "nyc",
        targetAppId: "friends",
        sourcePlatform: "x",
        contactIdentifier: handle,
        statedAge: 27,
        replyOrBioText: HIGH_SIGNAL_REPLY,
        tier1PublicProof: true,
        attendedIrlEvent: true,
        confirmedTimeWithin24h: true,
        memberOrAnchorVouched: true,
        valueDelivered: true,
        explicitPositiveSignal: true,
      });
      expect(scored.qualified).toBe(true);

      const contactEmail = `${scenario}@acme.com`;
      await store.upsertHuman({
        handleOrEmailHmac: scored.candidate!.contactHash,
        contactEmail,
        displayLabel: `Partner ${scenario}`,
        channel: "x",
        role: "creator",
        city: "nyc",
        lowestAge: scenario === "minor" ? 16 : 27,
        stopped: scenario === "stopped",
        banned: scenario === "banned",
      });
      if (scenario === "suppressed_email") {
        await store.recordContactSuppression({
          contactHash: keyedContactHash("email", contactEmail, env)!,
          reason: "email_unsubscribe",
          sourceChannel: "resend",
          isMinor: false,
        });
      }

      const promoted = await intake.promoteCandidate(scored.candidate!.id);
      expect(promoted.allowed).toBe(false);
      expect(promoted.inviteText).toBeNull();
      expect((await store.getIntakeCandidate(scored.candidate!.id))?.inviteAttempts).toBe(0);
    }
  });
});
