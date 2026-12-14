import { createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { stripQuotedInboundText } from "../../../packages/core/src/replies.ts";
import { dropDb, migratedDb, pgAvailable } from "../../../packages/platform/test/pg.ts";
import { classifyPolledGmailMessage } from "../src/adapters/gmail-draft.ts";
import {
  classifyInboundMessage,
  isOutOfOfficeMessage,
} from "../src/inbound-classifier.ts";
import { keyedContactHash } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore, PgMarketingStore, type MarketingStore } from "../src/store.ts";

function signWebhookHmac(secret: string, body: string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

describe("Inbound classifier bounce context, Exchange X-Auto-Response-Suppress, and Outlook quoting", () => {
  test("does not misclassify street numbers, semver versions, or conversational phrases as SMTP bounces across channels", () => {
    const positiveAddressEmail = classifyInboundMessage({
      channel: "email",
      eventType: "email.replied",
      from: "founder@studio.test",
      subject: "Re: NYC Salon",
      text: "Sounds great, send me the link! Our studio is at 550 Broadway (running v5.1.0).",
    });
    expect(positiveAddressEmail.kind).toBe("positive");
    expect(positiveAddressEmail.isHardBounce).toBe(false);
    expect(positiveAddressEmail.isReadyToJoin).toBe(true);

    const stopWith450Thread = classifyInboundMessage({
      channel: "email",
      eventType: "email.replied",
      from: "owner@venue.test",
      subject: "Re: Partnership at 450 Park Ave",
      text: "STOP emailing me right now, unsubscribe.\n\nOn Mon, Dec 7, 2026, Ops wrote:\n> Join our activation at 450 Park Ave (v4.2.1).",
    });
    expect(stopWith450Thread.kind).toBe("hard_stop");
    expect(stopWith450Thread.isSoftBounce).toBe(false);
    expect(stopWith450Thread.isHardStop).toBe(true);

    const smsAddressReply = classifyInboundMessage({
      channel: "sms",
      text: "Count me in! Meet at 552 West 24th St or try again later after 450pm.",
    });
    expect(smsAddressReply.kind).toBe("positive");
    expect(smsAddressReply.isHardBounce).toBe(false);
    expect(smsAddressReply.isSoftBounce).toBe(false);

    const socialNeutral = classifyInboundMessage({
      channel: "social",
      text: "That preview page does not exist on mobile — busy right now, try again later.",
    });
    expect(socialNeutral.isHardBounce).toBe(false);
    expect(socialNeutral.isSoftBounce).toBe(false);

    // Genuine MTA / DSN soft and hard bounces still classify accurately.
    const realGmailSoftDsn = classifyPolledGmailMessage(
      {
        threadId: "thr-dsn-soft",
        fromEmail: "mailer-daemon@googlemail.com",
        subject: "Delivery Status Notification (Delay)",
        snippet: "451 4.2.2 Over quota, try again later for target@acme.test",
        receivedLabel: "10:15 AM",
      },
      "ops@ntwrk.party",
    );
    expect(realGmailSoftDsn.kind).toBe("soft_bounce");
    expect(realGmailSoftDsn.isSoftBounce).toBe(true);

    const realGmailHardDsn = classifyInboundMessage({
      channel: "gmail_local",
      subject: "Undelivered Mail Returned to Sender",
      text: "550 5.1.1 <missing@acme.test>: Recipient address rejected: User unknown",
    });
    expect(realGmailHardDsn.kind).toBe("hard_bounce");
    expect(realGmailHardDsn.isHardBounce).toBe(true);

    // A mailer-daemon soft DSN whose 4.x.y diagnostic appears below a quoted separator must remain soft_bounce.
    const bounceSenderQuotedSoftDsn = classifyInboundMessage({
      channel: "email",
      from: "MAILER-DAEMON@mx.acme.test",
      subject: "Mail notice",
      text: "Could not deliver right now.\n-----Original Message-----\nDiagnostic-Code: smtp; 4.2.2 try again later",
    });
    expect(bounceSenderQuotedSoftDsn.kind).toBe("soft_bounce");
    expect(bounceSenderQuotedSoftDsn.isSoftBounce).toBe(true);

    // Explicit hard bounceType / 5.x.y dsnCode must not be downgraded to soft_bounce by soft-bounce text or quoted phrases.
    const explicitPermanentMailboxFull = classifyInboundMessage({
      channel: "email",
      eventType: "bounce",
      bounceType: "permanent",
      text: "The recipient's mailbox is full",
    });
    expect(explicitPermanentMailboxFull.kind).toBe("hard_bounce");
    expect(explicitPermanentMailboxFull.isHardBounce).toBe(true);

    const explicitHardQuotedSoftPhrase = classifyInboundMessage({
      channel: "email",
      eventType: "bounce",
      bounceType: "hard",
      text: "Delivery failed permanently.\n-----Original Message-----\nPlease try again later.",
    });
    expect(explicitHardQuotedSoftPhrase.kind).toBe("hard_bounce");
    expect(explicitHardQuotedSoftPhrase.isHardBounce).toBe(true);
  });

  test.each(["mailbox is full", "MAILBOX IS FULL"])(
    "preserves Gmail replies that say %s while classifying genuine delivery deferrals as soft_bounce",
    (phrase) => {
      const humanReply = classifyPolledGmailMessage(
        {
          threadId: "thread",
          fromEmail: "someone@example.test",
          subject: "Re: Event invite",
          snippet: `Count me in! My ${phrase}, so please text me the link.`,
          receivedLabel: "10:15",
        },
        null,
      );
      expect(humanReply.kind).toBe("reply");
      expect(humanReply.isSoftBounce).not.toBe(true);

      const dsnDeferral = classifyPolledGmailMessage(
        {
          threadId: "thread-dsn-deferral",
          fromEmail: "mailer-daemon@googlemail.com",
          subject: "Mail notice",
          snippet: `The recipient's ${phrase} right now.`,
          receivedLabel: "10:16",
        },
        null,
      );
      expect(dsnDeferral.kind).toBe("soft_bounce");
      expect(dsnDeferral.isSoftBounce).toBe(true);
    },
  );

  test("ignores Exchange X-Auto-Response-Suppress on human replies while preserving RFC 3834 Auto-Submitted OOO detection", () => {
    expect(
      isOutOfOfficeMessage({
        subject: "Re: Intro",
        text: "STOP emailing me, unsubscribe.",
        headers: { "X-Auto-Response-Suppress": "All" },
      }),
    ).toBe(false);

    const exchangeStop = classifyInboundMessage({
      channel: "email",
      eventType: "email.replied",
      subject: "Re: Intro",
      text: "Please unsubscribe me immediately.",
      headers: { "X-Auto-Response-Suppress": "DR, RN, NRN, OOF, AutoReply" },
    });
    expect(exchangeStop.kind).toBe("hard_stop");
    expect(exchangeStop.isOoo).toBe(false);
    expect(exchangeStop.isHardStop).toBe(true);

    const exchangePositive = classifyInboundMessage({
      channel: "work_email",
      eventType: "email.replied",
      subject: "Re: Coffee",
      text: "Sounds great, count me in!",
      headers: { "X-Auto-Response-Suppress": "OOF" },
    });
    expect(exchangePositive.kind).toBe("positive");
    expect(exchangePositive.isOoo).toBe(false);

    // Genuine RFC 3834 / Precedence auto-replies remain OOO.
    const genuineExchangeOof = classifyInboundMessage({
      channel: "email",
      subject: "Re: Coffee",
      text: "Back Monday. Unsubscribe from automated updates.",
      headers: {
        "Auto-Submitted": "auto-replied",
        "X-Auto-Response-Suppress": "All",
      },
    });
    expect(genuineExchangeOof.kind).toBe("ooo");
    expect(genuineExchangeOof.isHardStop).toBe(false);
  });

  test("strips Outlook Original Message blocks, long On-wrote headers, and simple Reply STOP footers", () => {
    const outlookReply = [
      "Sounds great, send me the link!",
      "",
      "-----Original Message-----",
      "From: The Network AI Assistant <intros@ntwrk.party>",
      "Sent: Monday, December 7, 2026 2:00 PM",
      "To: alex@venue.test",
      "Subject: NYC Salon Invite",
      "",
      "Hi Alex, we are hosting a salon in Soho.",
      "Reply STOP to opt out.",
    ].join("\n");

    expect(stripQuotedInboundText(outlookReply)).toBe("Sounds great, send me the link!");
    const classifiedOutlook = classifyInboundMessage({
      channel: "email",
      eventType: "email.replied",
      subject: "Re: NYC Salon Invite",
      text: outlookReply,
    });
    expect(classifiedOutlook.kind).toBe("positive");
    expect(classifiedOutlook.isHardStop).toBe(false);
    expect(classifiedOutlook.isReadyToJoin).toBe(true);

    const owaSeparatorReply = [
      "Count me in!",
      "________________________________",
      "From: The Network Growth Operations <very-long-sender-mailbox@notifications.ntwrk.party>",
      "Sent: Monday, December 7, 2026 2:15 PM",
      "To: sam@studio.test",
      "Subject: Quick intro",
      "",
      "Unsubscribe: https://ops.ntwrk.party/api/unsubscribe?token=abc",
    ].join("\n");
    expect(stripQuotedInboundText(owaSeparatorReply)).toBe("Count me in!");

    const outlookCcHeaderReply = [
      "Sounds great, count me in!",
      "",
      "From: The Network AI Assistant <intros@ntwrk.party>",
      "Sent: Monday, December 7, 2026 2:20 PM",
      "To: jordan@studio.test",
      "Cc: ops@studio.test",
      "Subject: NYC Salon Invite",
      "",
      "Hi Jordan, we are hosting a salon in Soho.",
      "Reply STOP or opt out: https://ops.ntwrk.party/api/unsubscribe?token=abc",
    ].join("\n");
    expect(stripQuotedInboundText(outlookCcHeaderReply)).toBe("Sounds great, count me in!");
    const classifiedOutlookCc = classifyInboundMessage({
      channel: "email",
      eventType: "email.replied",
      subject: "Re: NYC Salon Invite",
      text: outlookCcHeaderReply,
    });
    expect(classifiedOutlookCc.kind).toBe("positive");
    expect(classifiedOutlookCc.isHardStop).toBe(false);

    const longGmailHeaderReply =
      "Yes, let's connect! On Monday, December 7, 2026 at 2:30:00 PM Eastern Standard Time, The Network NYC Community Coordinator <community-coordinator-nyc-ops@mail.ntwrk.party> wrote: Hi there! Reply STOP to opt out.";
    expect(stripQuotedInboundText(longGmailHeaderReply)).toBe("Yes, let's connect!");
    expect(
      classifyInboundMessage({
        channel: "gmail_local",
        subject: "Re: Quick intro",
        text: longGmailHeaderReply,
      }).kind,
    ).toBe("positive");
  });

  test("enforces opt-outs and preserves positive replies over live createMarketingServer HTTP webhooks + Postgres 16", async ({
    onTestFinished,
  }) => {
    const clock = new SimClock(Date.UTC(2026, 11, 7, 18, 0, 0));
    const hashKey = "inbound-webhook-journey-hash-key-0123456789!";
    const webhookSecret = "inbound-webhook-journey-secret-0123456789!";
    const env = {
      NODE_ENV: "test",
      MARKETING_ENV: "test",
      PLATFORM_HASH_KEY: hashKey,
      MARKETING_WEBHOOK_SECRET: webhookSecret,
    };

    let store: MarketingStore;
    if (pgAvailable) {
      const dbUrl = await migratedDb("inbound_classifier_webhooks");
      onTestFinished(() => dropDb(dbUrl));
      store = new PgMarketingStore(dbUrl, { clock, hashKey });
      onTestFinished(() => store.close());
    } else {
      store = new MemoryMarketingStore({ clock });
    }

    const campaign = await store.createCampaign({
      slug: "nyc-inbound-webhook-journey",
      name: "NYC Inbound Webhook Journey",
      city: "nyc",
      appId: "ntwrk",
      desireLane: "ideal_friends",
      monthlyBudgetCents: 100_000,
    });
    const agent = await store.upsertAgent({
      personaId: "sloane",
      displayName: "Sloane",
      appId: "ntwrk",
      provider: "surplus",
      authMode: "api",
    });

    const stop450Email = "stop-450@venue.test";
    const exchangeStopEmail = "exchange-stop@corp.test";
    const positive550Email = "lead-550@studio.test";

    for (const [idx, email] of [stop450Email, exchangeStopEmail, positive550Email].entries()) {
      const h = await store.upsertHuman({
        handleOrEmailHmac: keyedContactHash("email", email, env) ?? `hmac_${idx}`,
        displayLabel: `Recipient ${idx + 1}`,
        channel: "email",
        role: "venue",
        city: "nyc",
        contactEmail: email,
      });
      await store.createOutreachMessage({
        campaignId: campaign.id,
        agentId: agent.id,
        humanId: h.id,
        channel: "email",
        tier: 1,
        subject: "NYC Salon at 450 Park Ave",
        bodySummary: "Hi! Would love to invite you. Reply STOP to opt out.",
        externalRef: `msg_inbound_${idx + 1}`,
        leakCheckPass: true,
        desiredStatus: "sent",
        dailyOutreachCap: 50,
      });
    }

    const srv = await createMarketingServer({
      store,
      clock,
      port: 0,
      token: "inbound-journey-operator-token-0123456789abcdef",
      env,
    });
    onTestFinished(() => srv.stop());

    const postEmailWebhook = async (payload: Record<string, unknown>) => {
      const raw = JSON.stringify(payload);
      return fetch(`${srv.url}/api/webhooks/email/resend`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-webhook-signature": signWebhookHmac(webhookSecret, raw),
        },
        body: raw,
      });
    };

    // 1) STOP reply on a thread mentioning "450 Park Ave" must suppress immediately (not soft-bounce 1/3).
    const res1 = await postEmailWebhook({
      type: "email.replied",
      data: {
        email_id: "msg_inbound_1",
        from: stop450Email,
        to: ["intros@ntwrk.party"],
        subject: "Re: NYC Salon at 450 Park Ave",
        text: "STOP emailing me, unsubscribe.\n\nOn Mon, Dec 7, 2026, Sloane wrote:\n> Join us at 450 Park Ave.",
      },
    });
    expect(res1.status).toBe(200);
    expect(
      srv.compliance.isContactSuppressedValue({ kind: "email", value: stop450Email }).suppressed,
    ).toBe(true);

    // 2) Exchange / Office 365 STOP reply carrying X-Auto-Response-Suppress must suppress (not OOO-ignore).
    const res2 = await postEmailWebhook({
      type: "email.replied",
      data: {
        email_id: "msg_inbound_2",
        from: exchangeStopEmail,
        to: ["intros@ntwrk.party"],
        subject: "Re: NYC Salon",
        text: "Unsubscribe me from all future emails.",
        headers: { "X-Auto-Response-Suppress": "All" },
      },
    });
    expect(res2.status).toBe(200);
    expect(
      srv.compliance.isContactSuppressedValue({ kind: "email", value: exchangeStopEmail })
        .suppressed,
    ).toBe(true);

    // 3) Positive Exchange reply mentioning "550 Broadway" + "v5.1.0" with X-Auto-Response-Suppress
    // must advance outreach to prospect_reply rather than hard-bouncing or OOO-ignoring.
    const res3 = await postEmailWebhook({
      type: "email.replied",
      data: {
        email_id: "msg_inbound_3",
        from: positive550Email,
        to: ["intros@ntwrk.party"],
        subject: "Re: NYC Salon",
        text: "Sounds great, send me the link! Our office is at 550 Broadway (v5.1.0).",
        headers: { "X-Auto-Response-Suppress": "OOF" },
      },
    });
    expect(res3.status).toBe(200);
    expect(
      srv.compliance.isContactSuppressedValue({ kind: "email", value: positive550Email })
        .suppressed,
    ).toBe(false);

    // Verify persisted Postgres suppressions via GET /api/suppressions and circuit breaker health.
    const supRes = await fetch(`${srv.url}/api/suppressions`, {
      headers: { authorization: `Bearer ${srv.token}` },
    });
    expect(supRes.status).toBe(200);
    const supBody = (await supRes.json()) as {
      suppressions: Array<{ contactHash: string; reason: string }>;
    };
    const persistedHashes = new Set(supBody.suppressions.map((s) => s.contactHash));
    expect(persistedHashes.has(keyedContactHash("email", stop450Email, env)!)).toBe(true);
    expect(persistedHashes.has(keyedContactHash("email", exchangeStopEmail, env)!)).toBe(true);
    expect(persistedHashes.has(keyedContactHash("email", positive550Email, env)!)).toBe(false);

    const breakerSnap = srv.compliance.getBreaker("paid:email:resend").snapshot();
    expect(breakerSnap.window.hardBounces).toBe(0);
    expect(breakerSnap.state).toBe("closed");

    const msg3 = await store.getOutreachMessageByExternalRef("msg_inbound_3");
    expect(msg3?.status).toBe("replied");
  });
});
