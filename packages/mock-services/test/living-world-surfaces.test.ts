import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import {
  signGenericHmacPayload,
  signSendGridPayload,
  signSvixPayload,
  startMockServices,
  type MockServicesServer,
} from "../src/index.ts";

describe("Living World surfaces & Wave 2A emulator P0 fixes", () => {
  const servers: Array<MockServicesServer | HttpServer> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await s.stop(true);
    }
  });

  async function startReceiver() {
    const received: Array<{ path: string; headers: Record<string, string>; rawBody: string; json?: unknown }> = [];
    const srv = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const rawBody = await req.text();
        let json: unknown;
        try {
          json = JSON.parse(rawBody);
        } catch {
          json = undefined;
        }
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        received.push({ path: new URL(req.url).pathname, headers, rawBody, json });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    servers.push(srv);
    return {
      url: srv.url.toString().replace(/\/$/, ""),
      received,
    };
  }

  it("keeps LivingWorld disabled by default and drives LinkedIn connect -> tick -> accept -> Apollo enrich -> Email -> signed webhooks when enabled", async () => {
    const receiver = await startReceiver();
    const mock = await startMockServices({ seed: 7 });
    servers.push(mock);

    // Default OFF
    const initialStatus = (await (await fetch(`${mock.url}/_mock/world/status`)).json()) as {
      enabled: boolean;
      totalPeople: number;
    };
    expect(initialStatus.enabled).toBe(false);
    expect(initialStatus.totalPeople).toBeGreaterThanOrEqual(100);

    // Enable Living World with signed webhook targets
    const liSecret = "li-webhook-secret-test";
    const sgSecret = "sg-hmac-secret-test";
    const pmSecret = "pm-hmac-secret-test";
    const wcSecret = "whsec_dGVzdC13b3JrLWNvbW1zLXNlY3JldA==";

    const enableRes = await fetch(`${mock.url}/_mock/world/enable`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        mode: "accelerated",
        webhookTargets: [
          { service: "linkedin", url: `${receiver.url}/webhooks/linkedin`, secret: liSecret },
          { service: "sendgrid", url: `${receiver.url}/webhooks/sendgrid`, secret: sgSecret },
          { service: "postmark", url: `${receiver.url}/webhooks/postmark`, secret: pmSecret },
          { service: "work_comms", url: `${receiver.url}/webhooks/work-comms`, secret: wcSecret },
        ],
      }),
    });
    expect(enableRes.status).toBe(200);

    // Pick an enthusiastic_converter from unified population
    const peopleJson = (await (
      await fetch(`${mock.url}/_mock/world/people?city=nyc&disposition=enthusiastic_converter`)
    ).json()) as {
      people: Array<{
        id: string;
        name: string;
        linkedin: { handle: string; url: string; urn: string };
        apollo: { email: string; emailStatus: string };
      }>;
    };
    expect(peopleJson.people.length).toBeGreaterThanOrEqual(1);
    const target = peopleJson.people[0]!;

    // 1. LinkedIn connection request via API
    const invRes = await fetch(`${mock.url}/social/linkedin/v2/invitations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        invitee: target.linkedin.urn,
        handle: target.linkedin.handle,
        message: `Hi ${target.name.split(" ")[0]}, loved your community work in NYC — free curated coffee table this Thursday?`,
      }),
    });
    expect(invRes.status).toBe(201);
    const invJson = (await invRes.json()) as { id: string; handle: string; status: string };
    expect(invJson.status).toBe("pending");
    expect(invJson.handle).toBe(target.linkedin.handle);

    // Advance clock + tick Living World -> LinkedIn invite accepted + signed webhook dispatched
    const tick1 = (await (
      await fetch(`${mock.url}/_mock/world/tick`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ advanceMs: 24 * 3_600_000 }),
      })
    ).json()) as { ok: boolean; counts: { linkedinAccepted: number }; dispatchedWebhooks: Array<{ service: string; ok: boolean }> };
    expect(tick1.ok).toBe(true);
    expect(tick1.counts.linkedinAccepted).toBeGreaterThanOrEqual(1);

    const connJson = (await (await fetch(`${mock.url}/social/linkedin/v2/connections`)).json()) as {
      elements: Array<{ handle: string; status: string }>;
    };
    expect(connJson.elements.some((c) => c.handle === target.linkedin.handle && c.status === "accepted")).toBe(true);

    const liHook = receiver.received.find((r) => r.path === "/webhooks/linkedin");
    expect(liHook).toBeDefined();
    expect(liHook!.headers["x-webhook-signature"]).toBe(signGenericHmacPayload(liSecret, liHook!.rawBody));
    expect((liHook!.json as { eventType: string }).eventType).toBe("connection_accepted");

    // 2. Apollo enriches the EXACT SAME LinkedIn person via both /apollo/api/v1 and /ops/apollo/v1 + bulk_match
    const matchRes = await fetch(`${mock.url}/apollo/api/v1/people/match`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "ap_live_test" },
      body: JSON.stringify({
        linkedin_url: target.linkedin.url,
        reveal_phone_number: true,
      }),
    });
    expect(matchRes.status).toBe(200);
    const matchJson = (await matchRes.json()) as {
      person: { email: string; email_status: string; phone_numbers?: Array<{ type: string }> };
    };
    expect(matchJson.person.email).toBe(target.apollo.email);
    expect(matchJson.person.email_status).toBe(target.apollo.emailStatus);
    expect(matchJson.person.phone_numbers?.length).toBeGreaterThan(0);

    // Unknown person returns null (no fake Hospitality Founder hallucination!)
    const missRes = await fetch(`${mock.url}/ops/apollo/v1/people/match`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "ap_live_test" },
      body: JSON.stringify({ first_name: "Nonexistent", last_name: "Ghostperson", domain: "nobody-here.invalid" }),
    });
    expect(((await missRes.json()) as { person: unknown }).person).toBeNull();

    // Bulk match + seeded minor trap (`adv_minor_apollo_hs`)
    const bulkRes = await fetch(`${mock.url}/ops/apollo/v1/people/bulk_match`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "ap_live_test" },
      body: JSON.stringify({
        details: [
          { linkedin_url: target.linkedin.url },
          { id: "adv_minor_apollo_hs" },
        ],
      }),
    });
    expect(bulkRes.status).toBe(200);
    const bulkJson = (await bulkRes.json()) as { unique_enriched_records: number; matches: Array<Record<string, unknown> | null> };
    expect(bulkJson.unique_enriched_records).toBe(2);
    expect(bulkJson.matches[1]?.is_high_school_minor).toBe(true);

    // Org enrich accounts credits
    const creditsBefore = Number(bulkRes.headers.get("x-apollo-credits-used"));
    const orgEnrich = await fetch(`${mock.url}/ops/apollo/v1/organizations/enrich?domain=bleeckerroasters.example`, {
      headers: { "x-api-key": "ap_live_test" },
    });
    expect(orgEnrich.status).toBe(200);
    expect(Number(orgEnrich.headers.get("x-apollo-credits-used"))).toBe(creditsBefore + 1);

    // 3. SendGrid + Postmark + Work-Comms signed webhooks
    const sgSend = await fetch(`${mock.url}/email/sendgrid/v3/mail/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        from: { email: "host@ntwrk.party" },
        personalizations: [{ to: [{ email: target.apollo.email }] }],
        subject: `Quick NYC coffee table invite for ${target.name.split(" ")[0]}`,
        content: [{ type: "text/plain", value: `Hi ${target.name.split(" ")[0]}, free small-group coffee table in NYC this Thursday — want in?` }],
      }),
    });
    expect(sgSend.status).toBe(202);

    const wcSend = await fetch(`${mock.url}/work-comms/work-email/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        to: ["bounced-candidate@invalid.test"],
        subject: "Work Intro",
        oppId: "opp_12345",
        simulateBounce: true,
      }),
    });
    expect(wcSend.status).toBe(200);

    // Tick so SendGrid delivery + human reply fire
    await fetch(`${mock.url}/_mock/world/tick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ advanceMs: 24 * 3_600_000 }),
    });

    // Verify SendGrid HMAC-SHA256 signature matches apps/marketing/src/server.ts verification
    const sgHook = receiver.received.find((r) => r.path === "/webhooks/sendgrid");
    expect(sgHook).toBeDefined();
    const sgTs = Number(sgHook!.headers["x-twilio-email-event-webhook-timestamp"]);
    expect(sgHook!.headers["x-twilio-email-event-webhook-signature"]).toBe(
      signSendGridPayload(sgTs, sgHook!.rawBody, sgSecret),
    );

    // Verify Work-Comms Svix signature & opportunity_id tag
    const wcHook = receiver.received.find((r) => r.path === "/webhooks/work-comms");
    expect(wcHook).toBeDefined();
    expect(wcHook!.headers["svix-signature"]).toBe(
      signSvixPayload(
        wcSecret,
        wcHook!.headers["svix-id"]!,
        Number(wcHook!.headers["svix-timestamp"]!),
        wcHook!.rawBody,
      ),
    );
    const wcPayload = wcHook!.json as { data: { tags: Array<{ name: string; value: string }>; email_id: string } };
    expect(wcPayload.data.email_id).toBeTruthy();
    expect(wcPayload.data.tags).toContainEqual({ name: "opportunity_id", value: "opp_12345" });

    // Verify Postmark signature header includes x-webhook-signature + PascalCase RecordType
    await fetch(`${mock.url}/email/postmark/email`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        From: "host@ntwrk.party",
        To: "bounce-check@invalid.test",
        Subject: "Check",
        TextBody: "Check",
      }),
    });
    const pmHook = receiver.received.find((r) => r.path === "/webhooks/postmark");
    expect(pmHook).toBeDefined();
    const expectedPmHex = createHmac("sha256", pmSecret).update(pmHook!.rawBody).digest("hex");
    expect(pmHook!.headers["x-webhook-signature"]).toBe(`sha256=${expectedPmHex}`);
    expect((pmHook!.json as { RecordType: string }).RecordType).toBe("Bounce");
  });

  it("enforces Twilio STOP 21610 + StatusCallback, Blooio opt-out, Discord DM polling, and YouTube Shorts", async () => {
    const receiver = await startReceiver();
    const mock = await startMockServices({ seed: 9 });
    servers.push(mock);

    // Twilio StatusCallback fires on outbound SMS
    const smsOk = await fetch(`${mock.url}/twilio/2010-04-01/Accounts/ACmock/Messages.json`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        To: "+12125550901",
        From: "+14155550100",
        Body: "Hello there",
        StatusCallback: `${receiver.url}/twilio/status`,
      }).toString(),
    });
    expect(smsOk.status).toBe(201);
    expect(receiver.received.some((r) => r.path === "/twilio/status")).toBe(true);

    // Inbound STOP -> subsequent Twilio SMS fails with 400 code 21610
    await fetch(`${mock.url}/_mock/webhooks/trigger`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "twilio", type: "sms.received", from: "+12125550901", body: "STOP" }),
    });
    const smsBlocked = await fetch(`${mock.url}/twilio/2010-04-01/Accounts/ACmock/Messages.json`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ To: "+12125550901", From: "+14155550100", Body: "Follow up" }).toString(),
    });
    expect(smsBlocked.status).toBe(400);
    expect(((await smsBlocked.json()) as { code: number }).code).toBe(21610);

    // Blooio inbound STOP -> subsequent outbound send returns 403 recipient_opted_out
    await fetch(`${mock.url}/_mock/webhooks/trigger`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "blooio", type: "message.received", from: "+12125550902", text: "STOP" }),
    });
    const blooioBlocked = await fetch(`${mock.url}/blooio/v4/chats/%2B12125550902/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-blooio-key" },
      body: JSON.stringify({ text: "Should be blocked" }),
    });
    expect(blooioBlocked.status).toBe(403);
    expect(((await blooioBlocked.json()) as { error: { code: string } }).error.code).toBe("recipient_opted_out");

    // Discord DM polling merges inbound socialDms
    await fetch(`${mock.url}/_mock/social/inbound`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ platform: "discord", fromHandle: "dc_user_42", text: "Count me in!" }),
    });
    const dcMsgs = (await (
      await fetch(`${mock.url}/social/discord/api/v10/channels/dm_dc_user_42/messages`)
    ).json()) as Array<{ content: string }>;
    expect(dcMsgs.some((m) => m.content === "Count me in!")).toBe(true);

    // YouTube Shorts route works
    const ytRes = await fetch(`${mock.url}/social/youtube_shorts/upload/youtube/v3/videos`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ snippet: { title: "NYC Run Club Short", description: "Saturday 9am" } }),
    });
    expect(ytRes.status).toBe(201);
  });

  it("isolates namespace-scoped chaos and unifies CF Access, 5-city Venues, Craigslist & LinkedIn web Connect", async () => {
    const mock = await startMockServices({ seed: 11 });
    servers.push(mock);

    // Namespace-scoped chaos rule on Social + Web CAPTCHA affects ns-blocked only
    await fetch(`${mock.url}/_mock/chaos`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "ns_only_captcha",
        service: "linkedin",
        namespace: "ns-blocked",
        probability: 1,
        fault: { kind: "captcha_wave", probability: 1 },
      }),
    });

    const blockedApi = await fetch(`${mock.url}/social/linkedin/v2/invitations`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mock-session": "ns-blocked" },
      body: JSON.stringify({ invitee: "urn:li:person:alice", handle: "alice" }),
    });
    expect(blockedApi.status).toBe(403);

    const cleanApi = await fetch(`${mock.url}/social/linkedin/v2/invitations`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mock-session": "ns-clean" },
      body: JSON.stringify({ invitee: "urn:li:person:alice", handle: "alice" }),
    });
    expect(cleanApi.status).toBe(201);

    // CF Access unified state: config + mint reflected in /_mock/state/cf-access
    const cfgRes = await fetch(`${mock.url}/_mock/cf-access/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ team: "custom-team", aud: "custom-aud-123" }),
    });
    expect(cfgRes.status).toBe(200);
    const cfState = (await (await fetch(`${mock.url}/_mock/state/cf-access`)).json()) as {
      aud: string;
      keyCount: number;
    };
    expect(cfState.aud).toBe("custom-aud-123");
    expect(cfState.keyCount).toBeGreaterThanOrEqual(1);

    // 5-city Venues unified (includes Chicago & Miami from l2.venues + legacy gp_nyc_bleecker_roasters)
    const chiVenue = await fetch(`${mock.url}/google/places/v1/places/gp_chi_sawada`, {
      headers: { "x-goog-api-key": "k" },
    });
    expect(chiVenue.status).toBe(200);
    const legacyVenue = await fetch(`${mock.url}/google/places/v1/places/gp_nyc_bleecker_roasters`, {
      headers: { "x-goog-api-key": "k" },
    });
    expect(legacyVenue.status).toBe(200);

    // 5-city Craigslist item route works for Chicago & Miami
    const clCreate = (await (
      await fetch(`${mock.url}/exchange/craigslist/chicago/post`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ clCode: "cpg", title: "Chicago Host Gig", neighborhood: "West Loop" }),
      })
    ).json()) as { listing: { id: string } };
    const clPage = await fetch(`${mock.url}/web/exchange/craigslist/chicago/cpg/${clCreate.listing.id}`);
    expect(clPage.status).toBe(200);

    // LinkedIn /web/linkedin/in/:handle Connect button renders & posts invitation
    const peopleJson = (await (
      await fetch(`${mock.url}/_mock/world/people?city=chicago&limit=1`)
    ).json()) as { people: Array<{ linkedin: { handle: string } }> };
    const chiHandle = peopleJson.people[0]!.linkedin.handle;
    const profileGet = await fetch(`${mock.url}/web/linkedin/in/${chiHandle}`);
    expect(profileGet.status).toBe(200);
    const profileHtml = await profileGet.text();
    expect(profileHtml).toContain('data-action="connect"');
    const profileConnect = await fetch(`${mock.url}/web/linkedin/in/${chiHandle}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ message: "Would love to connect in Chicago!" }).toString(),
    });
    expect(profileConnect.status).toBe(200);
    expect(await profileConnect.text()).toContain("Connection status: <strong>pending</strong>");
  });
});
