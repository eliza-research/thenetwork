import { createHmac } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { ApolloEnrichmentAdapter } from "../src/adapters/apollo.ts";
import { createPaidAdapterRegistry, spendAuthFromCampaign } from "../src/adapters/paid.ts";
import { SocialAdapterRegistry } from "../src/adapters/social.ts";
import { prepareBdKitShipment } from "../src/bd-engine.ts";
import { MarketingComplianceRuntime } from "../src/compliance-runtime.ts";
import { NullNetworkCoreBridge } from "../src/network-bridge.ts";
import { dispatchPlatformTouch } from "../src/platform-playbooks.ts";
import { canonicalContactHashes, keyedContactHash } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";
import { renderVideoVoiceover } from "../src/video-factory.ts";

const TEST_SECRET = "test-living-world-webhook-secret";
const TEST_TOKEN = "test-living-world-admin-token";
const TEST_HASH_KEY = "test-living-world-hash-key";

function asStr(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function signHmac(body: string, secret = TEST_SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

async function startMockLoopback() {
  const requests: RecordedRequest[] = [];
  const registeredWebhooks: Array<Record<string, unknown>> = [];
  const linkedinInvitations: Array<{
    id: string;
    handle: string;
    invitee: string;
    message: string;
    status: "pending" | "accepted" | "ignored" | "declined";
    updatedAt: string;
  }> = [];
  const linkedinMessages: Array<{
    id: string;
    sender: string;
    recipient: string;
    body: string;
    createdAt: string;
  }> = [];
  let forceChallengePlatform: string | null = null;
  let forceShadowbanPlatform: string | null = null;

  const server: HttpServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: Record<string, unknown> = {};
      if (raw.trim()) {
        try {
          const val: unknown = JSON.parse(raw);
          if (val && typeof val === "object" && !Array.isArray(val)) {
            parsed = val as Record<string, unknown>;
          }
        } catch {
          parsed = { raw };
        }
      }
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = reqUrl.pathname;
      const method = req.method ?? "GET";
      requests.push({ method, path, body: parsed });

      const sendJson = (status: number, body: unknown) => {
        res.statusCode = status;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify(body));
      };

      if (path === "/_mock/webhooks/register" && method === "POST") {
        registeredWebhooks.push(parsed);
        sendJson(201, { ok: true, id: parsed.id });
        return;
      }

      if (forceChallengePlatform && path.startsWith(`/social/${forceChallengePlatform}/`)) {
        sendJson(403, {
          ok: false,
          challenge_required: true,
          status: "needs_takeover",
          error: "challenge_required",
        });
        return;
      }

      if (path === "/social/linkedin/v2/invitations" && method === "POST") {
        const id = `li_inv_${linkedinInvitations.length + 1}`;
        const handle = asStr(parsed.handle, "unknown");
        const invitee = asStr(parsed.invitee, `urn:li:person:${handle}`);
        const rec = {
          id,
          handle,
          invitee,
          message: asStr(parsed.message),
          status: "pending" as const,
          updatedAt: "2026-11-28T15:00:00.000Z",
        };
        linkedinInvitations.push(rec);
        sendJson(201, {
          id,
          invitee,
          handle,
          status: "pending",
          createdAt: rec.updatedAt,
          ...(forceShadowbanPlatform === "linkedin" ? { shadowbanned: true } : {}),
        });
        return;
      }

      if (path === "/social/linkedin/v2/invitations" && method === "GET") {
        sendJson(200, { elements: linkedinInvitations });
        return;
      }

      if (path === "/social/linkedin/v2/connections" && method === "GET") {
        sendJson(200, {
          elements: linkedinInvitations.filter((inv) => inv.status === "accepted"),
        });
        return;
      }

      if (path === "/social/linkedin/v2/messages" && method === "GET") {
        sendJson(200, { elements: linkedinMessages });
        return;
      }

      if (path === "/social/linkedin/v2/messages" && method === "POST") {
        const id = `li_msg_${linkedinMessages.length + 1}`;
        linkedinMessages.push({
          id,
          sender: "operator",
          recipient: asStr(parsed.recipient, asStr(parsed.handle, "member")),
          body: asStr(parsed.body),
          createdAt: "2026-11-28T15:05:00.000Z",
        });
        sendJson(201, { id, status: "sent" });
        return;
      }

      if (path === "/social/x/2/tweets" && method === "POST") {
        sendJson(201, {
          data: { id: "tw_1", text: parsed.text },
          ...(forceShadowbanPlatform === "x" ? { shadowbanned: true } : {}),
        });
        return;
      }

      if (path === "/ops/apollo/v1/people/match" && method === "POST") {
        const li = asStr(parsed.linkedin_url).toLowerCase();
        if (li.includes("teen-prospect")) {
          sendJson(200, {
            person: {
              id: "ap_minor_1",
              name: "Jordan Teen",
              title: "High School Senior & Student Council",
              headline: "High School Senior at Stuyvesant High School",
              linkedin_url: parsed.linkedin_url,
              email: "jordan.teen@schoolclub.org",
              email_status: "verified",
              city: "nyc",
              organization: { name: "Stuyvesant High School", primary_domain: "schoolclub.org" },
            },
          });
          return;
        }
        const slug = li.split("/in/")[1]?.replace(/\/+$/, "") || "jane-founder";
        sendJson(200, {
          person: {
            id: `ap_${slug}`,
            name: "Jane Founder",
            title: "Co-Founder & CTO",
            headline: "Building local fintech infrastructure in NYC",
            linkedin_url: parsed.linkedin_url ?? `https://www.linkedin.com/in/${slug}`,
            email: `${slug}@acme-fintech.io`,
            email_status: "verified",
            city: "nyc",
            organization: { name: "Acme Fintech", primary_domain: "acme-fintech.io" },
          },
        });
        return;
      }

      if (path === "/ops/apollo/v1/people/bulk_match" && method === "POST") {
        const details = Array.isArray(parsed.details)
          ? (parsed.details as Array<Record<string, unknown>>)
          : [];
        const matches = details.map((d, idx) => {
          const li = asStr(d.linkedin_url);
          const slug = li.split("/in/")[1]?.replace(/\/+$/, "") || `bulk-${idx + 1}`;
          return {
            id: `ap_bulk_${idx + 1}`,
            name: `Bulk Founder ${idx + 1}`,
            title: "Founder",
            headline: "Engineering founder in NYC",
            linkedin_url: li || `https://www.linkedin.com/in/${slug}`,
            email: `${slug}@bulk-co.io`,
            email_status: "verified",
            city: "nyc",
            organization: { name: "Bulk Co", primary_domain: "bulk-co.io" },
          };
        });
        sendJson(200, { matches });
        return;
      }

      if (path === "/email/resend/emails" && method === "POST") {
        sendJson(200, { id: `re_${requests.length}` });
        return;
      }
      if (path === "/email/sendgrid/v3/mail/send" && method === "POST") {
        sendJson(202, { message_id: `sg_${requests.length}`, status: "accepted" });
        return;
      }
      if (path === "/email/postmark/email" && method === "POST") {
        sendJson(200, { MessageID: `pm_${requests.length}`, ErrorCode: 0, Message: "OK" });
        return;
      }
      if (path.startsWith("/ops/elevenlabs/v1/text-to-speech/") && method === "POST") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "audio/mpeg");
        res.end(Buffer.from([0xff, 0xfb, 0x90, 0x00]));
        return;
      }
      if (path === "/ops/runway/v1/image_to_video" && method === "POST") {
        sendJson(200, { id: `rwy_${requests.length}`, status: "PENDING" });
        return;
      }
      if (path === "/ops/heygen/v2/video/generate" && method === "POST") {
        sendJson(200, { error: null, data: { video_id: `hyg_${requests.length}` } });
        return;
      }
      if (path === "/ops/printful/orders" && method === "POST") {
        sendJson(200, { code: 200, result: { id: `pf_${requests.length}`, status: "draft" } });
        return;
      }
      if (path === "/ops/dub/links" && method === "POST") {
        sendJson(200, { id: `dub_${requests.length}`, shortLink: "http://127.0.0.1/go/test" });
        return;
      }

      sendJson(404, { error: `Unhandled mock path: ${method} ${path}` });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind loopback mock server");

  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    registeredWebhooks,
    linkedinInvitations,
    linkedinMessages,
    setForceChallenge: (platform: string | null) => {
      forceChallengePlatform = platform;
    },
    setForceShadowban: (platform: string | null) => {
      forceShadowbanPlatform = platform;
    },
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("Living World Marketing Engine Local Emulation & Edge Cases", () => {
  let mock: Awaited<ReturnType<typeof startMockLoopback>>;

  beforeAll(async () => {
    mock = await startMockLoopback();
  });

  afterAll(async () => {
    await mock.stop();
  });

  test("1. LinkedIn connect -> accept -> Apollo enrich -> SendGrid/Postmark + connection_note never posts publicly", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 28, 16, 0, 0));
    const store = new MemoryMarketingStore({ clock });
    const bridge = new NullNetworkCoreBridge(clock, { PLATFORM_HASH_KEY: TEST_HASH_KEY });
    const env = {
      NODE_ENV: "test",
      MARKETING_MOCK_BASE_URL: mock.url,
      MARKETING_WEBHOOK_SECRET: TEST_SECRET,
      PLATFORM_HASH_KEY: TEST_HASH_KEY,
    };

    const server = await createMarketingServer({
      store,
      clock,
      bridge,
      env,
      token: TEST_TOKEN,
      hostname: "127.0.0.1",
      port: 0,
    });

    try {
      // External MARKETING_MOCK_BASE_URL should auto-register webhooks on boot!
      expect(mock.registeredWebhooks.some((w) => w.service === "linkedin")).toBe(true);
      expect(mock.registeredWebhooks.some((w) => w.service === "sendgrid")).toBe(true);
      expect(mock.registeredWebhooks.some((w) => w.service === "postmark")).toBe(true);

      // Create an UNARMED campaign (billingArmed: false) to verify mock_twin works seamlessly!
      const campaign = await store.createCampaign({
        slug: "lw-unarmed-nyc",
        name: "Living World NYC",
        appId: "career",
        city: "nyc",
        billingArmed: false,
        status: "active",
      });

      // Dispatch connection_note via /api/playbooks/dispatch -> MUST hit /v2/invitations, NEVER /v2/rest/posts
      const dispatchRes = await fetch(`${server.url}/api/playbooks/dispatch`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TEST_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          campaignId: campaign.id,
          city: "nyc",
          platform: "linkedin",
          contactIdentifier: "https://www.linkedin.com/in/jane-founder/",
          identifierKind: "handle",
          interactionKind: "connection_note",
          bodyText: "Loved your distributed systems writeup in NYC — would love to connect.",
          dryRun: false,
        }),
      });
      expect(dispatchRes.status).toBe(200);
      expect(mock.requests.some((r) => r.path === "/social/linkedin/v2/invitations")).toBe(true);
      expect(mock.requests.some((r) => r.path === "/social/linkedin/v2/rest/posts")).toBe(false);

      // Dedicated /api/playbooks/linkedin/connect route
      const connectRes = await fetch(`${server.url}/api/playbooks/linkedin/connect`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TEST_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          campaignId: campaign.id,
          city: "nyc",
          handle: "https://www.linkedin.com/in/alex-builder",
          message: "Saw your NYC hardware meetup post — would love to connect.",
        }),
      });
      expect(connectRes.status).toBe(200);
      const connectJson = (await connectRes.json()) as { ok: boolean; handle: string };
      expect(connectJson.ok).toBe(true);
      expect(connectJson.handle).toBe("alex-builder");

      // Simulate LinkedIn connection_accepted webhook -> triggers Apollo enrich
      const acceptBody = JSON.stringify({
        eventType: "connection_accepted",
        senderHandle: "jane-founder",
        invitationId: "li_inv_1",
        campaignId: campaign.id,
        city: "nyc",
      });
      const acceptRes = await fetch(`${server.url}/api/webhooks/social/linkedin`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-webhook-signature": signHmac(acceptBody),
        },
        body: acceptBody,
      });
      expect(acceptRes.status).toBe(200);
      const acceptJson = (await acceptRes.json()) as {
        connectionAdvanced: boolean;
        enrichedEmail: string | null;
      };
      expect(acceptJson.connectionAdvanced).toBe(true);
      expect(acceptJson.enrichedEmail).toBe("jane-founder@acme-fintech.io");

      // Verify SendGrid, Postmark, Runway, HeyGen, Printful (BD kit), and Apollo bulk_match in mock_twin with billingArmed: false!
      const paid = createPaidAdapterRegistry({ clock, env, store });
      const spend = spendAuthFromCampaign(campaign, 1, { tier: 3, env });

      const sg = await paid.execute(
        "email",
        { to: "jane-founder@acme-fintech.io", subject: "Quick NYC peer intro", text: "Hi Jane, quick note. Reply STOP to opt out." },
        { campaignId: campaign.id, idempotencyKey: "lw-sg-1", spend, preferredProvider: "sendgrid" },
      );
      expect(sg.ok).toBe(true);
      expect(sg.provider).toBe("sendgrid");

      const pm = await paid.execute(
        "email",
        { to: "jane-founder@acme-fintech.io", subject: "Quick NYC peer intro 2", text: "Hi Jane, quick note. Reply STOP to opt out." },
        { campaignId: campaign.id, idempotencyKey: "lw-pm-1", spend, preferredProvider: "postmark" },
      );
      expect(pm.ok).toBe(true);
      expect(pm.provider).toBe("postmark");

      const rwy = await paid.execute(
        "media_video",
        { kind: "short_clip", promptOrScript: "NYC coffee walk clip", durationSec: 5, aspectRatio: "9:16" },
        { campaignId: campaign.id, idempotencyKey: "lw-rwy-1", spend: spendAuthFromCampaign(campaign, 200, { tier: 3, env }), preferredProvider: "runway" },
      );
      expect(rwy.ok).toBe(true);
      expect(rwy.provider).toBe("runway");

      const hyg = await paid.execute(
        "media_video",
        { kind: "avatar_video", promptOrScript: "NYC intro clip", durationSec: 5, aspectRatio: "9:16" },
        { campaignId: campaign.id, idempotencyKey: "lw-hyg-1", spend: spendAuthFromCampaign(campaign, 200, { tier: 3, env }), preferredProvider: "heygen" },
      );
      expect(hyg.ok).toBe(true);
      expect(hyg.provider).toBe("heygen");

      // Video factory renderVideoVoiceover calls "media_video" (not "elevenlabs")
      const vid = await store.createVideoAsset({
        campaignId: campaign.id,
        title: "SoHo Street Clip",
        hook: "Sponsored by The Network — real friends in SoHo",
        script: "Sponsored by The Network. #Ad. Meet real people in NYC at friends.help.",
        platform: "tiktok",
        stage: "script",
        ftcDisclosed: true,
        sponsored: true,
      });
      const rendered = await renderVideoVoiceover({
        asset: vid,
        store,
        paidAdapters: {
          execute: async (
            tool: "media_video" | "elevenlabs",
            payload: Record<string, unknown>,
            opts?: { dryRun?: boolean; preferredProvider?: string },
          ) => {
            expect(tool).toBe("media_video");
            expect(opts?.preferredProvider).toBe("elevenlabs");
            const r = await paid.execute(
              "media_video",
              {
                kind: "voiceover",
                promptOrScript: asStr(payload.promptOrScript),
                durationSec: 25,
                aspectRatio: "9:16",
              },
              {
                campaignId: campaign.id,
                idempotencyKey: `vf:${vid.id}`,
                spend: spendAuthFromCampaign(campaign, 50, { tier: 3, env }),
                preferredProvider: "elevenlabs",
              },
            );
            return { ok: r.ok, externalRef: r.externalRef, data: r.data ?? undefined, reason: r.reason };
          },
        },
      });
      expect(rendered.ok).toBe(true);

      // BD prepareBdKitShipment wires print_fliers (Printful)
      const deal = await store.createBdDeal({
        campaignId: campaign.id,
        city: "nyc",
        venueName: "Bleecker Roasters",
        vertical: "friendship",
        stage: "contracted",
        offeredCents: 25_000,
        contactEmail: "owner@bleecker.coffee",
      });
      const kit = await prepareBdKitShipment({
        deal,
        store,
        paidAdapters: paid,
        clock,
        dryRun: false,
      });
      expect(kit.printDispatch?.ok).toBe(true);
      expect(mock.requests.some((r) => r.path === "/ops/printful/orders")).toBe(true);

      // Apollo bulk_match
      const apollo = new ApolloEnrichmentAdapter({ store, clock, bridge, env });
      const bulk = await apollo.bulkEnrichPeople([
        { campaignId: campaign.id, linkedinUrl: "https://www.linkedin.com/in/founder-one" },
        { campaignId: campaign.id, linkedinUrl: "https://www.linkedin.com/in/founder-two" },
      ]);
      expect(bulk.results).toHaveLength(2);
      expect(bulk.results.every((r) => r.ok && r.person?.verifiedWorkEmail)).toBe(true);
      expect(mock.requests.some((r) => r.path === "/ops/apollo/v1/people/bulk_match")).toBe(true);

      // Read helpers on SocialAdapterRegistry
      const social = new SocialAdapterRegistry({ env, clock });
      const invs = await social.listLinkedinInvitations();
      expect(invs.ok).toBe(true);
      expect(invs.elements.length).toBeGreaterThanOrEqual(2);
    } finally {
      await server.stop();
    }
  });

  test("2. Polite refusal cross-channel STOP fan-out, email isReply(from), soft vs hard bounce, and social spam breaker trip", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 28, 17, 0, 0));
    const store = new MemoryMarketingStore({ clock });
    const bridge = new NullNetworkCoreBridge(clock, { PLATFORM_HASH_KEY: TEST_HASH_KEY });
    const env = {
      NODE_ENV: "test",
      MARKETING_MOCK_BASE_URL: mock.url,
      MARKETING_WEBHOOK_SECRET: TEST_SECRET,
      SENDGRID_WEBHOOK_SECRET: TEST_SECRET,
      PLATFORM_HASH_KEY: TEST_HASH_KEY,
    };

    const server = await createMarketingServer({
      store,
      clock,
      bridge,
      env,
      token: TEST_TOKEN,
      hostname: "127.0.0.1",
      port: 0,
    });

    try {
      const campaign = await store.createCampaign({
        slug: "lw-refusal-nyc",
        name: "Refusal Fanout NYC",
        appId: "career",
        city: "nyc",
        billingArmed: false,
        status: "active",
      });
      const agent = await store.upsertAgent({
        personaId: "operator",
        displayName: "Operator",
        appId: "ntwrk",
        provider: "chatgpt",
        authMode: "cli",
        sessionRef: "sub:test:refusal",
        sessionHealthy: true,
        failoverProvider: null,
        dailyTurnCap: 20,
        turnsUsedToday: 0,
        cooldownUntil: null,
        status: "idle",
      });

      const liSlug = "sam-refuser";
      const liEmail = "sam.refuser@company.io";
      const liHash = canonicalContactHashes("handle", `https://www.linkedin.com/in/${liSlug}`, env, "linkedin")[0];
      expect(liHash).toBeTruthy();
      const human = await store.upsertHuman({
        handleOrEmailHmac: liHash ?? liSlug,
        displayLabel: "Sam Refuser",
        channel: "linkedin",
        role: "vip",
        city: "nyc",
        contactEmail: liEmail,
      });
      const vip = await store.createVipProspect({
        campaignId: campaign.id,
        city: "nyc",
        name: "Sam Refuser",
        archetype: "startup_founder",
        publicSource: `https://www.linkedin.com/in/${liSlug}`,
        contactEmail: liEmail,
        status: "invited",
      });
      const queuedMsg = await store.createOutreachMessage({
        campaignId: campaign.id,
        agentId: agent.id,
        humanId: human.id,
        channel: "email",
        tier: 1,
        subject: "Follow up",
        bodySummary: "Quick follow up",
        leakCheckPass: true,
        desiredStatus: "queued",
      });

      // Polite refusal on LinkedIn DM -> MUST suppress LinkedIn + Email + mark human stopped + decline VIP + cancel queued outreach!
      const refusalBody = JSON.stringify({
        eventType: "dm_reply",
        senderHandle: liSlug,
        body: "No, thanks — not interested right now.",
        campaignId: campaign.id,
      });
      const refusalRes = await fetch(`${server.url}/api/webhooks/social/linkedin`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-webhook-signature": signHmac(refusalBody),
        },
        body: refusalBody,
      });
      expect(refusalRes.status).toBe(200);
      const refusalJson = (await refusalRes.json()) as { isStop: boolean };
      expect(refusalJson.isStop).toBe(true);

      const updatedHuman = await store.getHuman(human.id);
      expect(updatedHuman?.stopped).toBe(true);
      const updatedVip = await store.getVipProspect(vip.id);
      expect(updatedVip?.status).toBe("declined");
      const updatedMsg = await store.getOutreachMessage(queuedMsg.id);
      expect(updatedMsg?.status).toBe("blocked_stop");

      const emailHash = keyedContactHash("email", liEmail, env)!;
      expect(await store.isContactSuppressed(emailHash)).not.toBeNull();
      expect(server.compliance.isContactSuppressedValue({ kind: "email", value: liEmail }).suppressed).toBe(true);

      // Email webhook isReply MUST read `from` (not `to`)
      const replyVip = await store.createVipProspect({
        campaignId: campaign.id,
        city: "nyc",
        name: "Warm Replier",
        archetype: "startup_founder",
        publicSource: "warm-source",
        contactEmail: "warm.replier@founder.io",
        status: "invited",
      });
      const replyPayload = JSON.stringify({
        event: "email.replied",
        data: {
          from: "warm.replier@founder.io",
          to: "ops@ntwrk.party",
          text: "Count me in for Tuesday coffee in SoHo — building a new design tool!",
        },
      });
      const replyRes = await fetch(`${server.url}/api/webhooks/email/sendgrid`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-webhook-signature": signHmac(replyPayload),
        },
        body: replyPayload,
      });
      expect(replyRes.status).toBe(200);
      expect((await store.getVipProspect(replyVip.id))?.status).toBe("replied");

      // Soft bounce #1 and #2 do NOT permanently suppress; soft bounce #3 escalates & suppresses
      const softEmail = "temp.mailbox@company.io";
      const softHash = keyedContactHash("email", softEmail, env)!;
      for (let i = 1; i <= 2; i += 1) {
        const sbBody = JSON.stringify({ event: "deferred", email: softEmail });
        const sbRes = await fetch(`${server.url}/api/webhooks/email/sendgrid`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-webhook-signature": signHmac(sbBody) },
          body: sbBody,
        });
        expect(sbRes.status).toBe(200);
        expect(await store.isContactSuppressed(softHash)).toBeNull();
      }
      const sb3Body = JSON.stringify({ event: "deferred", email: softEmail });
      await fetch(`${server.url}/api/webhooks/email/sendgrid`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-webhook-signature": signHmac(sb3Body) },
        body: sb3Body,
      });
      expect(await store.isContactSuppressed(softHash)).not.toBeNull();

      // Hard bounce suppresses immediately on #1
      const hardEmail = "invalid.user@nowhere.io";
      const hardHash = keyedContactHash("email", hardEmail, env)!;
      const hbBody = JSON.stringify({ event: "bounce", email: hardEmail, bounce_type: "hard" });
      await fetch(`${server.url}/api/webhooks/email/sendgrid`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-webhook-signature": signHmac(hbBody) },
        body: hbBody,
      });
      expect(await store.isContactSuppressed(hardHash)).not.toBeNull();

      // Social spam_report trips social:x circuit breaker
      const spamBody = JSON.stringify({
        eventType: "spam_report",
        senderHandle: "angry_user",
        body: "Stop spamming me",
      });
      const spamRes = await fetch(`${server.url}/api/webhooks/social/x`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-webhook-signature": signHmac(spamBody) },
        body: spamBody,
      });
      expect(spamRes.status).toBe(200);
      const spamJson = (await spamRes.json()) as { isSpamReport: boolean; breakerTripped: boolean };
      expect(spamJson.isSpamReport).toBe(true);
      expect(spamJson.breakerTripped).toBe(true);
      expect(server.compliance.getBreaker("social:x").canDispatch().allowed).toBe(false);

      // Skeptical objection ("Is this free? How did you find me?") triggers playbook auto-reply
      const objBody = JSON.stringify({
        eventType: "dm_reply",
        senderHandle: "curious-founder",
        body: "How did you find me? And is this free?",
        campaignId: campaign.id,
      });
      const objRes = await fetch(`${server.url}/api/webhooks/social/linkedin`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-webhook-signature": signHmac(objBody) },
        body: objBody,
      });
      expect(objRes.status).toBe(200);
      const objJson = (await objRes.json()) as {
        isStop: boolean;
        objection: string | null;
        autoReplyText: string | null;
        autoReplyDispatched: boolean;
      };
      expect(objJson.isStop).toBe(false);
      expect(objJson.objection).toBe("privacy_data");
      expect(objJson.autoReplyText).toBeTruthy();
      expect(objJson.autoReplyDispatched).toBe(true);
    } finally {
      await server.stop();
    }
  });

  test("3. Already-in-network dedup, Apollo post-enrich minor fan-out, challenge takeover & shadowban, and daemon single follow-up", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 1, 16, 0, 0));
    const store = new MemoryMarketingStore({ clock });
    const env = {
      NODE_ENV: "test",
      MARKETING_MOCK_BASE_URL: mock.url,
      MARKETING_WEBHOOK_SECRET: TEST_SECRET,
      PLATFORM_HASH_KEY: TEST_HASH_KEY,
    };
    const bridge = new NullNetworkCoreBridge(clock, env);
    bridge.registerActiveMember("existing.member@network.io");
    bridge.registerActiveMember("+12125550199");

    // Already-in-network member dedup blocks Apollo enrichment and contact fence
    const fence = await bridge.checkContactFence({ email: "existing.member@network.io" });
    expect(fence.allowed).toBe(false);
    expect(fence.alreadyMember).toBe(true);
    expect(fence.reason).toBe("already_network_member");

    const apollo = new ApolloEnrichmentAdapter({ store, clock, bridge, env });
    const dedupEnrich = await apollo.enrichPerson({ email: "existing.member@network.io" });
    expect(dedupEnrich.ok).toBe(false);
    expect(dedupEnrich.blockedReason).toBe("already_network_member");

    // Apollo post-enrich minor detection MUST suppress BOTH email AND originating LinkedIn URL/slug!
    const minorLinkedin = "https://www.linkedin.com/in/teen-prospect";
    const minorEnrich = await apollo.enrichPerson({ linkedinUrl: minorLinkedin });
    expect(minorEnrich.ok).toBe(false);
    expect(minorEnrich.blockedReason).toBe("apollo_minor_blocked");

    for (const h of canonicalContactHashes("handle", minorLinkedin, env, "linkedin")) {
      const sup = await store.isContactSuppressed(h);
      expect(sup?.isMinor).toBe(true);
    }
    const minorEmailHash = keyedContactHash("email", "jordan.teen@schoolclub.org", env)!;
    expect((await store.isContactSuppressed(minorEmailHash))?.isMinor).toBe(true);

    // Subsequent LinkedIn touch to that minor is blocked!
    const blockedTouch = await dispatchPlatformTouch({
      store,
      bridge,
      clock,
      env,
      city: "nyc",
      platform: "linkedin",
      contactIdentifier: "teen-prospect",
      identifierKind: "handle",
      interactionKind: "connection_note",
      bodyText: "Hey would love to connect in NYC.",
      dryRun: false,
    });
    expect(blockedTouch.allowed).toBe(false);

    // 403 challenge_required -> needs_takeover + breaker opened; shadowban -> breaker opened
    const compliance = new MarketingComplianceRuntime({ env, clock });
    const social = new SocialAdapterRegistry({ env, clock, compliance });
    mock.setForceChallenge("linkedin");
    try {
      const chal = await social.dispatch({
        platform: "linkedin",
        action: "connect",
        recipientHandle: "challenge-target",
        text: "Saw your NYC engineering talk — would love to connect.",
        idempotencyKey: "lw-chal-1",
      });
      expect(chal.ok).toBe(false);
      expect(chal.mode).toBe("needs_takeover");
      expect(chal.needsTakeover).toBe(true);
      expect(compliance.getBreaker("social:linkedin").canDispatch().allowed).toBe(false);
    } finally {
      mock.setForceChallenge(null);
    }

    mock.setForceShadowban("x");
    try {
      const sb = await social.dispatch({
        platform: "x",
        action: "post",
        text: "Hosting a small neighborhood coffee walk in SoHo this Saturday.",
        idempotencyKey: "lw-sb-1",
      });
      expect(sb.ok).toBe(true);
      expect(sb.shadowbanned).toBe(true);
      expect(compliance.getBreaker("social:x").canDispatch().allowed).toBe(false);
    } finally {
      mock.setForceShadowban(null);
    }

    // Autonomous daemon Day-14 follow-up dispatches ONCE and NEVER re-fires on Day 15/16!
    const server = await createMarketingServer({
      store,
      clock,
      bridge,
      env,
      token: TEST_TOKEN,
      hostname: "127.0.0.1",
      port: 0,
    });
    try {
      const camp = await store.createCampaign({
        slug: "lw-daemon-followup",
        name: "Daemon Followup NYC",
        appId: "career",
        city: "nyc",
        billingArmed: false,
        status: "active",
      });
      await store.createVipProspect({
        campaignId: camp.id,
        city: "nyc",
        name: "Quiet Founder",
        archetype: "startup_founder",
        publicSource: "yc-directory",
        contactEmail: "quiet.founder@startup.io",
        inviteDraft: "Hi Quiet, loved your storage paper — hosting an 8-person NYC dinner.",
        status: "invited",
      });

      // Advance 15 days -> first daemon tick dispatches single follow-up
      clock.advance(15 * 86_400_000);
      const tick1 = await server.daemon.tickNow();
      expect((tick1.followUpsDue ?? []).filter((f) => f.kind === "vip")).toHaveLength(1);

      // Advance Day 16 and Day 17 -> MUST NOT re-fire!
      clock.advance(86_400_000);
      const tick2 = await server.daemon.tickNow();
      expect((tick2.followUpsDue ?? []).filter((f) => f.kind === "vip")).toHaveLength(0);

      clock.advance(86_400_000);
      const tick3 = await server.daemon.tickNow();
      expect((tick3.followUpsDue ?? []).filter((f) => f.kind === "vip")).toHaveLength(0);
    } finally {
      await server.stop();
    }
  });
});
