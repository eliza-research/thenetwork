import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { AdAdapterRegistry } from "../src/adapters/ads.ts";
import { createApolloEnrichmentAdapter } from "../src/adapters/apollo.ts";
import { createPaidAdapterRegistry, spendAuthFromCampaign } from "../src/adapters/paid.ts";
import { SocialAdapterRegistry } from "../src/adapters/social.ts";
import { classifyTwilioLookupLineType } from "../src/antifraud.ts";
import { BdPipelineEngine } from "../src/bd-engine.ts";
import { DeviceBridge } from "../src/devices/bridge.ts";
import {
  fetchApolloSearchLeads,
  fetchDatingDiscoveryLeads,
  fetchGithubNycBuilders,
  fetchHnBuilders,
  fetchHnHiringThreads,
  fetchOpenAlexResearchers,
  fetchRedditNycFeeds,
  fetchSecFormDVips,
  parseClinicalTrialsPis,
} from "../src/discovery.ts";
import { createLiveFiatPayoutTransport } from "../src/fiat-payout.ts";
import { classifyInboundMessage } from "../src/inbound-classifier.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore } from "../src/store.ts";
import { renderVideoVoiceover, resolvePersonaVoiceId } from "../src/video-factory.ts";

const BASE_MS = Date.parse("2026-12-06T18:00:00Z");
const urlOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
const bodyTextOf = (body: BodyInit | null | undefined): string =>
  typeof body === "string" ? body : "";

describe("Phase 3 P0 API/Webhook/Adapter/Discovery/Device Regressions", () => {
  test("Twilio Lookup rejects immediately when sms_pumping_risk.number_blocked === true", () => {
    const res = classifyTwilioLookupLineType({
      line_type_intelligence: { type: "mobile", carrier_name: "Verizon" },
      sms_pumping_risk: { sms_pumping_risk_score: 12, number_blocked: true },
    });
    expect(res.phoneLineType).toBe("postpaid");
    expect(res.blocked).toBe(true);
  });

  test("Inbound classifier classifies Resend email.delivery_delayed as soft_bounce", () => {
    const res = classifyInboundMessage({
      channel: "email",
      eventType: "email.delivery_delayed",
      subject: "",
      text: "",
    });
    expect(res.isSoftBounce).toBe(true);
    expect(res.isHardBounce).toBe(false);
  });

  test("Inbound classifier does not read a human reply with generic bounce phrases as a bounce", () => {
    const soft = classifyInboundMessage({
      channel: "gmail_local",
      from: "person@example.com",
      subject: "Re: intro",
      text: "Busy today, try again later — sounds great though, send me the link!",
    });
    expect(soft.isSoftBounce).toBe(false);
    expect(soft.kind).toBe("positive");

    const hard = classifyInboundMessage({
      channel: "email",
      eventType: "email.replied",
      from: "person@example.com",
      subject: "Re: intro",
      text: "That old venue does not exist anymore. Sounds great, count me in!",
    });
    expect(hard.isHardBounce).toBe(false);
    expect(hard.kind).toBe("positive");

    const realSoft = classifyInboundMessage({
      channel: "gmail_local",
      from: "mailer-daemon@example.com",
      subject: "Delivery incomplete",
      text: "Mailbox full, try again later.",
    });
    expect(realSoft.kind).toBe("soft_bounce");

    const realHard = classifyInboundMessage({
      channel: "email",
      eventType: "email.bounced",
      from: "mailer-daemon@example.com",
      text: "550 address does not exist",
    });
    expect(realHard.kind).toBe("hard_bounce");
  });

  test("BD Engine buildQrBatchPlan uses ext_ prefix when dubLinkId is absent or a URL", () => {
    const engine = new BdPipelineEngine();
    const planNoId = engine.buildQrBatchPlan({
      deal: { id: "deal_1", city: "nyc", venueName: "Blue Bottle", vertical: "friends" },
      sequenceNumber: 1,
      env: {},
    });
    expect(planNoId.dubPatchPayload.endpoint).toContain("/links/ext_bd%3Adeal_1%3ACOAST-NYC-BLUE-BOTTLE-001");

    const planWithUrl = engine.buildQrBatchPlan({
      deal: { id: "deal_1", city: "nyc", venueName: "Blue Bottle", vertical: "friends" },
      sequenceNumber: 1,
      dubLinkId: "https://go.friends.help/COAST-NYC-BLUE-BOTTLE-001",
      env: {},
    });
    expect(planWithUrl.dubPatchPayload.endpoint).toContain("/links/ext_bd%3Adeal_1%3ACOAST-NYC-BLUE-BOTTLE-001");

    const planWithRealId = engine.buildQrBatchPlan({
      deal: { id: "deal_1", city: "nyc", venueName: "Blue Bottle", vertical: "friends" },
      sequenceNumber: 1,
      dubLinkId: "cl_real_dub_id_42",
      env: {},
    });
    expect(planWithRealId.dubPatchPayload.endpoint).toBe("https://api.dub.co/links/cl_real_dub_id_42");
  });

  test("Tremendous fiat payout routes sandbox to testflight.tremendous.com and always includes reward.products", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchFn: typeof fetch = (input, init) => {
      const url = urlOf(input);
      const rawBody = bodyTextOf(init?.body);
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      calls.push({ url, body });
      return Promise.resolve(new Response(JSON.stringify({ order: { id: "trm_ord_sandbox_1" } }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }));
    };
    const transport = createLiveFiatPayoutTransport({
      env: { TREMENDOUS_API_KEY: "TEST_sandbox_key" },
      fetchFn,
    });
    const out = await transport.dispatch({
      version: "1",
      taskId: "task_1",
      proofId: "proof_1",
      workerId: "worker_1",
      rail: "fiat_tremendous",
      realm: "sandbox",
      providerAccount: "trm_acct_1",
      amountCents: 2500,
      currency: "usd",
      destinationRef: "worker@example.com",
      fundingRef: "BALANCE",
      correlation: "corr_1",
    });
    expect(out.kind).toBe("settled");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://testflight.tremendous.com/api/v2/orders");
    const reward = calls[0].body.reward as Record<string, unknown>;
    expect(Array.isArray(reward.products)).toBe(true);
    expect((reward.products as string[]).length).toBeGreaterThan(0);
  });

  test("Paid adapters wire parity: Resend UA, SendGrid X-Message-ID, Postmark Accept+ErrorCode, AgentMail required inbox, Stripe metadata, Dub tagNames, Apollo body flags, RentAHuman nested schema + Accept", async () => {
    const clock = new SimClock(BASE_MS);
    const store = new MemoryMarketingStore({ clock });
    const campaign = await store.createCampaign({
      slug: "p0-wire-parity",
      name: "P0 Wire Parity",
      city: "nyc",
      appId: "friends",
      billingArmed: true,
      monthlyBudgetCents: 100_000,
      dailyCapCents: 50_000,
      maxTaskCents: 25_000,
    });

    const recorded: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];
    const fetchFn: typeof fetch = async (input, init) => {
      await Promise.resolve();
      const url = urlOf(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const body = typeof init?.body === "string" ? init.body : "";
      recorded.push({ url, method: init?.method ?? "GET", headers, body });
      if (url.includes("api.resend.com")) {
        return new Response(JSON.stringify({ id: "re_123" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("api.sendgrid.com")) {
        return new Response(null, { status: 202, headers: { "x-message-id": "sg_hdr_987" } });
      }
      if (url.includes("api.postmarkapp.com")) {
        return new Response(JSON.stringify({ ErrorCode: 406, Message: "Inactive recipient" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("api.stripe.com")) {
        return new Response(JSON.stringify({ id: "tr_live_1" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("api.dub.co")) {
        return new Response(JSON.stringify({ id: "dub_id_77", shortLink: "https://go.ntwrk.party/slug1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("api.apollo.io")) {
        return new Response(JSON.stringify({ person: { id: "ap_p_1" } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("rentahuman.ai")) {
        const rpc = JSON.parse(body) as { id: string };
        return new Response(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              structuredContent: {
                bountyId: "rah_live_1",
                status: "open",
                isChargeUnread: false,
                charge: { amount: 5000, currency: "usd" },
              },
            },
          })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(JSON.stringify({ id: "ok_1" }), { status: 200, headers: { "content-type": "application/json" } });
    };

    const env = {
      MARKETING_LIVE_BILLING: "1",
      RESEND_API_KEY: "re_test",
      SENDGRID_API_KEY: "sg_test",
      POSTMARK_SERVER_TOKEN: "pm_test",
      AGENTMAIL_API_KEY: "am_test",
      STRIPE_SECRET_KEY: "sk_live_test",
      DUB_API_KEY: "dub_test",
      APOLLO_API_KEY: "ap_test",
      RENTAHUMAN_API_KEY: "rah_test",
      MARKETING_LIVE_ALLOWLIST_EMAILS: "alice@example.com",
    };
    const reg = createPaidAdapterRegistry({ clock, store, env, fetchFn, payoutTransportWired: true });
    const mkSpend = (cents: number) => spendAuthFromCampaign(campaign, cents, { tier: 4, env });

    // Resend sends User-Agent
    const reRes = await reg.execute(
      "email",
      { to: "alice@example.com", subject: "Hi", text: "Hello there" },
      { campaignId: campaign.id, idempotencyKey: "re-1", spend: mkSpend(1), preferredProvider: "resend" },
    );
    expect(reRes.ok).toBe(true);
    expect(recorded.at(-1)?.headers["user-agent"]).toBe("thenetwork/1.0");

    // SendGrid captures X-Message-ID on 202 empty body
    const sgRes = await reg.execute(
      "email",
      { to: "alice@example.com", subject: "Hi", text: "Hello there" },
      { campaignId: campaign.id, idempotencyKey: "sg-1", spend: mkSpend(1), preferredProvider: "sendgrid" },
    );
    expect(sgRes.ok).toBe(true);
    expect(sgRes.externalRef).toBe("sg_hdr_987");

    // Postmark sends Accept: application/json and rejects ErrorCode !== 0
    const pmRes = await reg.execute(
      "email",
      { to: "alice@example.com", subject: "Hi", text: "Hello there" },
      { campaignId: campaign.id, idempotencyKey: "pm-1", spend: mkSpend(1), preferredProvider: "postmark" },
    );
    expect(pmRes.ok).toBe(false);
    expect(pmRes.reason).toContain("ErrorCode 406");
    expect(recorded.at(-1)?.headers["accept"]).toBe("application/json");

    // AgentMail missing AGENTMAIL_INBOX_ID is not silently configured as "default"
    const emailStatus = reg.get("email").getStatus(env);
    const amStatus = emailStatus.providers.find((p) => p.id === "agentmail");
    expect(amStatus?.configured).toBe(false);
    expect(amStatus?.missingEnv).toContain("AGENTMAIL_INBOX_ID");

    // Stripe includes metadata[campaignId] and metadata[taskId]
    const stRes = await reg.execute(
      "payouts",
      { rail: "stripe_connect", recipientId: "acct_1", recipientName: "Alice", amountCents: 1000, memo: "Payout" },
      { campaignId: campaign.id, taskId: "task_99", idempotencyKey: "st-1", spend: mkSpend(1000), preferredProvider: "stripe_connect" },
    );
    expect(stRes.ok).toBe(true);
    const stripeForm = new URLSearchParams(recorded.at(-1)?.body ?? "");
    expect(stripeForm.get("metadata[campaignId]")).toBe(campaign.id);
    expect(stripeForm.get("metadata[taskId]")).toBe("task_99");

    // Dub sends tagNames (not tags)
    const dubRes = await reg.execute(
      "qr_links",
      { destinationUrl: "https://friends.help/nyc", qrBatchCode: "NYC-1", tags: ["nyc", "qr"] },
      { campaignId: campaign.id, idempotencyKey: "dub-1", spend: mkSpend(5) },
    );
    expect(dubRes.ok).toBe(true);
    const dubBody = JSON.parse(recorded.at(-1)?.body ?? "{}") as Record<string, unknown>;
    expect(dubBody.tagNames).toEqual(["nyc", "qr"]);
    expect(dubBody.tags).toBeUndefined();

    // Apollo puts run_waterfall_email: false in JSON body
    const apCost = reg.estimateCostCents("enrichment", { email: "founder@acme.io" });
    const apRes = await reg.execute(
      "enrichment",
      { email: "founder@acme.io" },
      { campaignId: campaign.id, idempotencyKey: "ap-1", spend: mkSpend(apCost) },
    );
    expect(apRes.ok, apRes.reason).toBe(true);
    const apBody = JSON.parse(recorded.at(-1)?.body ?? "{}") as Record<string, unknown>;
    expect(apBody.run_waterfall_email).toBe(false);
    expect(apBody.run_waterfall_phone).toBe(false);

    // RentAHuman sends nested schema + Accept: application/json, text/event-stream and parses SSE
    const rahRes = await reg.execute(
      "rentahuman",
      {
        city: "nyc",
        neighborhood: "SoHo",
        title: "Flyer Drop",
        brief: "Hand out QR cards in SoHo",
        shiftHours: 2,
        budgetCents: 5000,
        requiredProofs: ["photo"],
      },
      { campaignId: campaign.id, idempotencyKey: "rah-1", spend: mkSpend(5000) },
    );
    expect(rahRes.ok).toBe(true);
    expect(rahRes.externalRef).toBe("rah_live_1");
    expect(recorded.at(-1)?.headers["accept"]).toBe("application/json, text/event-stream");
    const rahBody = JSON.parse(recorded.at(-1)?.body ?? "{}") as { params: { arguments: Record<string, unknown> } };
    expect(rahBody.params.arguments.category).toBe("field_activation");
    expect(rahBody.params.arguments.location).toMatchObject({ city: "New York City", isRemoteAllowed: false });
    expect(rahBody.params.arguments.pay).toMatchObject({ type: "fixed", estimatedHours: 2 });
    expect(rahBody.params.arguments.proof).toMatchObject({ types: ["photo"] });
  });

  test("Media/Print adapters: HeyGen character, Runway gen4_turbo+promptImage, Kling HS256 JWT, Hedra keyframe+model UUID, Printful store+confirm, 4over HMAC+jobs, Lob quantity parity, video-factory PaidAdapterRegistry", async () => {
    const clock = new SimClock(BASE_MS);
    const store = new MemoryMarketingStore({ clock });
    const campaign = await store.createCampaign({
      slug: "media-print-parity",
      name: "Media & Print Parity",
      city: "nyc",
      appId: "slop",
      billingArmed: true,
      monthlyBudgetCents: 100_000,
      dailyCapCents: 50_000,
      maxTaskCents: 25_000,
    });

    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fetchFn: typeof fetch = async (input, init) => {
      await Promise.resolve();
      const url = urlOf(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const body = init?.body && typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      calls.push({ url, headers, body });
      if (url.includes("elevenlabs.io")) {
        return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        });
      }
      if (url.includes("heygen.com")) return new Response(JSON.stringify({ data: { video_id: "hyg_1" } }), { status: 200 });
      if (url.includes("klingai.com")) return new Response(JSON.stringify({ data: { task_id: "kl_1" } }), { status: 200 });
      if (url.includes("printful.com")) return new Response(JSON.stringify({ result: { id: 4242 } }), { status: 200 });
      if (url.includes("4over.com")) return new Response(JSON.stringify({ order_id: "fo_1" }), { status: 200 });
      return new Response(JSON.stringify({ id: "ok_media_1" }), { status: 200 });
    };

    const env = {
      MARKETING_LIVE_BILLING: "1",
      ELEVENLABS_API_KEY: "el_key",
      ELEVENLABS_VOICE_ID_CHADWICK: "customVoice123",
      HEYGEN_API_KEY: "hyg_key",
      RUNWAY_API_KEY: "rwy_key",
      KLING_ACCESS_KEY: "kl_ak",
      KLING_SECRET_KEY: "kl_sk",
      HEDRA_API_KEY: "hed_key",
      HEDRA_MODEL_ID: "11111111-2222-3333-4444-555555555555",
      PRINTFUL_API_KEY: "pf_key",
      PRINTFUL_STORE_ID: "store_99",
      FOUROVER_PUBLIC_KEY: "fo_pub",
      FOUROVER_PRIVATE_KEY: "fo_priv",
      LOB_API_KEY: "lob_key",
    };
    const reg = createPaidAdapterRegistry({ clock, store, env, fetchFn });
    const mkSpend = (cents: number) => spendAuthFromCampaign(campaign, cents, { tier: 3, env });

    // HeyGen includes required character object
    const hyg = await reg.execute(
      "media_video",
      { kind: "avatar_video", promptOrScript: "Hello", durationSec: 10, avatarId: "avatar_abc" },
      { campaignId: campaign.id, idempotencyKey: "hyg-1", spend: mkSpend(500), preferredProvider: "heygen" },
    );
    expect(hyg.ok).toBe(true);
    const hygInputs = calls.at(-1)?.body.video_inputs as Array<Record<string, unknown>>;
    expect(hygInputs[0]?.character).toMatchObject({ type: "avatar", avatar_id: "avatar_abc" });

    // Runway requires promptImage & uses gen4_turbo + 1280:720
    const rwyMissing = await reg.execute(
      "media_video",
      { kind: "short_clip", promptOrScript: "Walk", durationSec: 5, aspectRatio: "16:9" },
      { campaignId: campaign.id, idempotencyKey: "rwy-miss", spend: mkSpend(500), preferredProvider: "runway" },
    );
    expect(rwyMissing.ok).toBe(false);
    expect(rwyMissing.reason).toContain("promptImage");

    const rwyOk = await reg.execute(
      "media_video",
      { kind: "short_clip", promptOrScript: "Walk", durationSec: 5, aspectRatio: "16:9", promptImage: "https://cdn.ntwrk.party/frame.png" },
      { campaignId: campaign.id, idempotencyKey: "rwy-ok", spend: mkSpend(500), preferredProvider: "runway" },
    );
    expect(rwyOk.ok).toBe(true);
    expect(calls.at(-1)?.body).toMatchObject({
      model: "gen4_turbo",
      ratio: "1280:720",
      promptImage: "https://cdn.ntwrk.party/frame.png",
    });

    // Kling signs HS256 JWT using clock
    const kl = await reg.execute(
      "media_video",
      { kind: "short_clip", promptOrScript: "NYC clip", durationSec: 5 },
      { campaignId: campaign.id, idempotencyKey: "kl-1", spend: mkSpend(500), preferredProvider: "kling" },
    );
    expect(kl.ok).toBe(true);
    const klAuth = calls.at(-1)?.headers["authorization"] ?? "";
    expect(klAuth).toMatch(/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

    // Hedra sends model UUID + start_keyframe_id + audio_id
    const hed = await reg.execute(
      "media_video",
      { kind: "avatar_video", promptOrScript: "Talk", durationSec: 10, startKeyframeId: "kf_1", audioId: "aud_1" },
      { campaignId: campaign.id, idempotencyKey: "hed-1", spend: mkSpend(500), preferredProvider: "hedra" },
    );
    expect(hed.ok).toBe(true);
    expect(calls.at(-1)?.body).toMatchObject({
      ai_model_id: "11111111-2222-3333-4444-555555555555",
      start_keyframe_id: "kf_1",
      audio_id: "aud_1",
    });

    // Printful sends X-PF-Store-Id and ?confirm=1
    const pf = await reg.execute(
      "print_fliers",
      { quantity: 10, productType: "tabletop_cards", qrBatchCode: "NYC-1", destinationAddress: "142 Bleecker St", artworkUrl: "https://cdn.ntwrk.party/art.pdf" },
      { campaignId: campaign.id, idempotencyKey: "pf-1", spend: mkSpend(500), preferredProvider: "printful" },
    );
    expect(pf.ok).toBe(true);
    expect(calls.at(-1)?.url).toContain("?confirm=1");
    expect(calls.at(-1)?.headers["x-pf-store-id"]).toBe("store_99");

    // 4over signs HMAC-SHA256 and includes jobs[]
    const fo = await reg.execute(
      "print_fliers",
      { quantity: 100, productType: "fliers", qrBatchCode: "NYC-2", destinationAddress: "142 Bleecker St", artworkUrl: "https://cdn.ntwrk.party/art.pdf" },
      { campaignId: campaign.id, idempotencyKey: "fo-1", spend: mkSpend(1000), preferredProvider: "fourover" },
    );
    expect(fo.ok).toBe(true);
    expect(calls.at(-1)?.headers["x-4over-public-key"]).toBe("fo_pub");
    expect(calls.at(-1)?.headers["x-4over-signature"]).toMatch(/^[a-f0-9]{64}$/);
    expect(Array.isArray(calls.at(-1)?.body.jobs)).toBe(true);

    // Lob enforces quantity/recipients parity
    const lobBad = await reg.execute(
      "print_fliers",
      {
        quantity: 5,
        productType: "postcards",
        qrBatchCode: "NYC-3",
        destinationAddress: "142 Bleecker St",
        recipient: { name: "Jane", addressLine1: "142 Bleecker St", city: "New York", stateCode: "NY", zip: "10012" },
        artworkUrl: "https://cdn.ntwrk.party/art.pdf",
      },
      { campaignId: campaign.id, idempotencyKey: "lob-bad", spend: mkSpend(500), preferredProvider: "lob" },
    );
    expect(lobBad.ok).toBe(false);
    expect(lobBad.reason).toContain("recipients.length");

    // video-factory renderVideoVoiceover works directly with PaidAdapterRegistry and preserves audio
    expect(resolvePersonaVoiceId("chadwick", env)).toBe("customVoice123");
    const asset = await store.createVideoAsset({
      campaignId: campaign.id,
      title: "Chadwick Swipe Roast",
      hook: "Sponsored by The Network — adults 18+ in NYC",
      script: "Sponsored by The Network. #Ad. Stop swiping forever on slop.date.",
      platform: "tiktok",
      stage: "script",
      ftcDisclosed: true,
      sponsored: true,
    });
    const rendered = await renderVideoVoiceover({
      asset,
      store,
      personaId: "chadwick",
      paidAdapters: reg,
      env,
    });
    expect(rendered.ok).toBe(true);
    expect(rendered.audioBytes).toBe(4);
    expect(rendered.audioBase64).toBe(Buffer.from([0x49, 0x44, 0x33, 0x04]).toString("base64"));
    expect(rendered.renderRef).toContain("data:audio/mpeg;base64,");
  });

  test("Ads adapters: Google Ads v23 + valid Campaign + conversionDateTime + login-customer-id; Meta Ads v22.0 + pixel events + special_ad_categories + action_source + fbc", async () => {
    const clock = new SimClock(BASE_MS);
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fetchFn: typeof fetch = (input, init) => {
      const url = urlOf(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const rawBody = bodyTextOf(init?.body);
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      calls.push({ url, headers, body });
      return Promise.resolve(new Response(JSON.stringify({ id: "ad_1", results: [{ resourceName: "customers/1234567890/campaigns/1" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
    };
    const ads = new AdAdapterRegistry({
      clock,
      fetchFn,
      env: {
        NODE_ENV: "test",
        MARKETING_LIVE_BILLING: "1",
        GOOGLE_ADS_ACCESS_TOKEN: "g_tok",
        GOOGLE_ADS_CUSTOMER_ID: "123-456-7890",
        GOOGLE_ADS_LOGIN_CUSTOMER_ID: "999-888-7777",
        META_ADS_ACCESS_TOKEN: "m_tok",
        META_ADS_ACCOUNT_ID: "act_555",
        META_PIXEL_ID: "px_888",
      },
    });
    const spend = {
      tier: 3,
      amountCents: 2000,
      perTaskCapCents: 10_000,
      dailySpentCents: 0,
      dailyCapCents: 50_000,
      monthlySpentCents: 0,
      monthlyCapCents: 200_000,
      billingArmed: true,
      lockdown: false,
      useSlopCash: false,
      slopCashEnabled: false,
    };

    const gLaunch = await ads.launchCampaign({
      platform: "google_ads",
      campaignName: "NYC Search",
      city: "nyc",
      objective: "CONVERSIONS",
      dailyBudgetCents: 2000,
      destinationUrl: "https://friends.help",
      adCopy: "Real friends",
      idempotencyKey: "g-1",
      spend,
    });
    expect(gLaunch.ok).toBe(true);
    expect(calls.at(-1)?.url).toBe("https://googleads.googleapis.com/v23/customers/1234567890/campaigns:mutate");
    expect(calls.at(-1)?.headers["login-customer-id"]).toBe("9998887777");
    const gCreate = ((calls.at(-1)?.body.operations as Array<Record<string, unknown>>)[0].create) as Record<string, unknown>;
    expect(gCreate.status).toBe("ENABLED");
    expect(gCreate.containsEuPoliticalAdvertising).toBe("DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING");
    expect(gCreate.campaignBudget).toBe("customers/1234567890/campaignBudgets/-1");
    expect(gCreate.manualCpc).toEqual({});
    expect(gCreate.budgetMicros).toBeUndefined();

    const gConv = await ads.sendConversionEvent({
      platform: "google_ads",
      eventName: "signup",
      valueCents: 1500,
      eventId: "ev_1",
      eventTimeSec: Math.floor(BASE_MS / 1000),
      gclid: "gclid_abc",
    });
    expect(gConv.ok).toBe(true);
    const gConvEntry = (calls.at(-1)?.body.conversions as Array<Record<string, unknown>>)[0];
    expect(gConvEntry.conversionDateTime).toBe("2026-12-06 18:00:00+00:00");

    const mLaunch = await ads.launchCampaign({
      platform: "meta_ads",
      campaignName: "NYC Meta",
      city: "nyc",
      objective: "OUTCOME_LEADS",
      dailyBudgetCents: 2000,
      destinationUrl: "https://friends.help",
      adCopy: "Real friends",
      idempotencyKey: "m-1",
      spend,
    });
    expect(mLaunch.ok).toBe(true);
    expect(calls.at(-1)?.url).toBe("https://graph.facebook.com/v22.0/act_555/campaigns");
    expect(calls.at(-1)?.body.special_ad_categories).toEqual(["NONE"]);

    const mConv = await ads.sendConversionEvent({
      platform: "meta_ads",
      eventName: "Lead",
      valueCents: 1500,
      eventId: "ev_m1",
      eventTimeSec: Math.floor(BASE_MS / 1000),
      fbclid: "IwAR123",
    });
    expect(mConv.ok).toBe(true);
    expect(calls.at(-1)?.url).toBe("https://graph.facebook.com/v22.0/px_888/events");
    const mData = (calls.at(-1)?.body.data as Array<Record<string, unknown>>)[0];
    expect(mData.action_source).toBe("website");
    expect((mData.user_data as Record<string, unknown>).fbc).toBe(`fb.1.${BASE_MS}.IwAR123`);
  });

  test("Social adapters: LinkedIn headers+payload+x-restli-id, Reddit form-urlencoded+api_type, YouTube multipart upload, X user token+DM resolution, IG v22.0+status poll, TikTok error.code+charset+DM guard, Discord UA", async () => {
    const clock = new SimClock(BASE_MS);
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];
    const fetchFn: typeof fetch = async (input, init) => {
      await Promise.resolve();
      const url = urlOf(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const body =
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? Buffer.from(init.body).toString("utf8")
            : "";
      calls.push({ url, method: init?.method ?? "GET", headers, body });

      if (url.includes("api.linkedin.com/rest/posts")) {
        return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:999" } });
      }
      if (url.includes("oauth.reddit.com")) {
        return new Response(JSON.stringify({ json: { errors: [], data: { name: "t3_abc" } } }), { status: 200 });
      }
      if (url.includes("googleapis.com/upload/youtube/v3/videos")) {
        return new Response(JSON.stringify({ id: "yt_vid_1" }), { status: 200 });
      }
      if (url.includes("api.x.com/2/users/by/username/")) {
        return new Response(JSON.stringify({ data: { id: "42424242", username: "alice" } }), { status: 200 });
      }
      if (url.includes("api.x.com/2/dm_conversations/with/42424242/messages")) {
        return new Response(JSON.stringify({ data: { dm_event_id: "dm_x_1" } }), { status: 201 });
      }
      if (url.includes("graph.instagram.com/v22.0/me/media_publish")) {
        return new Response(JSON.stringify({ id: "ig_post_1" }), { status: 200 });
      }
      if (url.includes("graph.instagram.com/v22.0/ig_cnt_1?fields=status_code")) {
        return new Response(JSON.stringify({ id: "ig_cnt_1", status_code: "FINISHED" }), { status: 200 });
      }
      if (url.includes("graph.instagram.com/v22.0/me/media")) {
        return new Response(JSON.stringify({ id: "ig_cnt_1" }), { status: 200 });
      }
      if (url.includes("open.tiktokapis.com")) {
        return new Response(JSON.stringify({ data: {}, error: { code: "url_ownership_unverified", message: "Unverified" } }), { status: 200 });
      }
      if (url.includes("discord.com/api/v10/users/@me/channels")) {
        return new Response(JSON.stringify({ id: "ch_1" }), { status: 200 });
      }
      if (url.includes("discord.com/api/v10/channels/ch_1/messages")) {
        return new Response(JSON.stringify({ id: "msg_1" }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "ok" }), { status: 200 });
    };

    const social = new SocialAdapterRegistry({
      clock,
      fetchFn,
      env: {
        NODE_ENV: "test",
        MARKETING_LIVE_SEND: "1",
        MARKETING_LIVE_ALLOWLIST_HANDLES: "alice,80351110224678912",
        LINKEDIN_ACCESS_TOKEN: "li_tok",
        LINKEDIN_AUTHOR_URN: "urn:li:person:abc",
        REDDIT_ACCESS_TOKEN: "rd_tok",
        YOUTUBE_ACCESS_TOKEN: "yt_tok",
        X_API_USER_ACCESS_TOKEN: "x_user_tok",
        INSTAGRAM_ACCESS_TOKEN: "ig_tok",
        TIKTOK_ACCESS_TOKEN: "tt_tok",
        DISCORD_BOT_TOKEN: "dc_tok",
      },
    });

    // LinkedIn
    const li = await social.dispatch({
      platform: "linkedin",
      text: "Sponsored by The Network #Ad — real NYC intros",
      idempotencyKey: "li-1",
    });
    expect(li.ok).toBe(true);
    expect(li.externalRef).toBe("urn:li:share:999");
    expect(calls.at(-1)?.headers["linkedin-version"]).toBe("202611");
    expect(calls.at(-1)?.headers["x-restli-protocol-version"]).toBe("2.0.0");
    const liBody = JSON.parse(calls.at(-1)?.body ?? "{}") as Record<string, unknown>;
    expect(liBody.author).toBe("urn:li:person:abc");
    expect(liBody.lifecycleState).toBe("PUBLISHED");
    expect(liBody.distribution).toBeTruthy();

    // Reddit
    const rd = await social.dispatch({
      platform: "reddit",
      subreddit: "nyc",
      title: "NYC meetup #Ad",
      text: "Sponsored by The Network #Ad",
      idempotencyKey: "rd-1",
    });
    expect(rd.ok).toBe(true);
    expect(calls.at(-1)?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(calls.at(-1)?.headers["user-agent"]).toContain("(by /u/");
    const rdParams = new URLSearchParams(calls.at(-1)?.body ?? "");
    expect(rdParams.get("api_type")).toBe("json");

    // YouTube multipart upload
    const yt = await social.dispatch({
      platform: "youtube_shorts",
      title: "NYC Clip #Ad",
      text: "Sponsored by The Network #Ad",
      idempotencyKey: "yt-1",
    });
    expect(yt.ok).toBe(true);
    expect(calls.at(-1)?.url).toBe("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=multipart&part=snippet,status");
    expect(calls.at(-1)?.headers["content-type"]).toContain("multipart/related; boundary=");

    // X DM resolves handle -> numeric ID with user token
    const xDm = await social.dispatch({
      platform: "x",
      recipientHandle: "alice",
      isDm: true,
      hasRecordedConsent: true,
      text: "Sponsored by The Network #Ad — thanks for opting in!",
      idempotencyKey: "x-dm-1",
    });
    expect(xDm.ok).toBe(true);
    expect(xDm.externalRef).toBe("dm_x_1");
    expect(calls.at(-1)?.url).toBe("https://api.x.com/2/dm_conversations/with/42424242/messages");
    expect(calls.at(-1)?.headers["authorization"]).toBe("Bearer x_user_tok");

    // Instagram v22.0 polls container status_code === FINISHED
    const ig = await social.dispatch({
      platform: "instagram",
      text: "Sponsored by The Network #Ad",
      idempotencyKey: "ig-1",
    });
    expect(ig.ok).toBe(true);
    expect(calls.some((c) => c.url === "https://graph.instagram.com/v22.0/ig_cnt_1?fields=status_code")).toBe(true);

    // TikTok rejects error.code !== ok on HTTP 200 + sends charset=UTF-8 + blocks DMs
    const ttErr = await social.dispatch({
      platform: "tiktok",
      text: "Sponsored by The Network #Ad",
      idempotencyKey: "tt-1",
    });
    expect(ttErr.ok).toBe(false);
    expect(ttErr.reason).toContain("url_ownership_unverified");
    expect(calls.at(-1)?.headers["content-type"]).toBe("application/json; charset=UTF-8");

    const ttDm = await social.dispatch({
      platform: "tiktok",
      isDm: true,
      recipientHandle: "alice",
      hasRecordedConsent: true,
      text: "Sponsored by The Network #Ad",
      idempotencyKey: "tt-dm-1",
    });
    expect(ttDm.ok).toBe(false);
    expect(ttDm.reason).toContain("tiktok_dm_not_supported_on_open_api");

    // Discord sends mandatory DiscordBot User-Agent
    const dc = await social.dispatch({
      platform: "discord",
      recipientId: "80351110224678912",
      isDm: true,
      hasRecordedConsent: true,
      text: "Sponsored by The Network #Ad",
      idempotencyKey: "dc-1",
    });
    expect(dc.ok).toBe(true);
    expect(calls.at(-1)?.headers["user-agent"]).toBe("DiscordBot (https://ntwrk.party, 1.0)");
  });

  test("Discovery & Apollo & WDA fixes: Apollo obfuscated last_name + body waterfall flags, GitHub token+headers+hydration, HN search_by_date+no OR, OpenAlex api_key, SEC UA, ClinicalTrials responsibleParty, Reddit OAuth, Dating firstName, WDA W3C actions+value.sessionId", async () => {
    const clock = new SimClock(BASE_MS);
    const store = new MemoryMarketingStore({ clock });
    const reqs: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      await Promise.resolve();
      const url = urlOf(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const body = typeof init?.body === "string" ? init.body : "";
      reqs.push({ url, headers, body });

      if (url.includes("/mixed_people/api_search")) {
        return new Response(
          JSON.stringify({
            people: [{ id: "p_obf_1", first_name: "Ada", last_name_obfuscated: "Lo***e", title: "CTO", organization: { name: "Analytical Inc" }, has_email: true }],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/people/match")) {
        return new Response(
          JSON.stringify({ person: { id: "p_obf_1", first_name: "Ada", last_name: "Lovelace", email: "ada@analytical.io", email_status: "verified" } }),
          { status: 200 },
        );
      }
      if (url.includes("api.github.com/search/users")) {
        return new Response(JSON.stringify({ items: [{ id: 1, login: "octobuilder", html_url: "https://github.com/octobuilder", score: 1 }] }), { status: 200 });
      }
      if (url.includes("api.github.com/users/octobuilder")) {
        return new Response(JSON.stringify({ login: "octobuilder", name: "Octo Builder", bio: "Building AI agents in SoHo", location: "New York, NY" }), { status: 200 });
      }
      if (url.includes("hn.algolia.com")) {
        return new Response(JSON.stringify({ hits: [] }), { status: 200 });
      }
      if (url.includes("api.openalex.org")) {
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      }
      if (url.includes("efts.sec.gov")) {
        return new Response(JSON.stringify({ hits: { hits: [] } }), { status: 200 });
      }
      if (url.includes("oauth.reddit.com")) {
        return new Response(JSON.stringify({ data: { children: [] } }), { status: 200 });
      }
      if (url.includes("/dating/")) {
        return new Response(JSON.stringify({ profiles: [{ id: "dp_1", firstName: "Maya", age: 27, bio: "Coffee lover" }] }), { status: 200 });
      }
      if (url.endsWith("/status")) {
        return new Response(JSON.stringify({ value: { ready: true } }), { status: 200 });
      }
      if (url.endsWith("/session")) {
        return new Response(JSON.stringify({ value: { sessionId: "w3c_sess_1", capabilities: {} } }), { status: 200 });
      }
      if (url.endsWith("/wda/batteryInfo")) {
        return new Response(JSON.stringify({ value: { level: 0.65, state: 2, tempC: 31 } }), { status: 200 });
      }
      if (url.endsWith("/actions")) {
        return new Response(JSON.stringify({ value: null }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    // Apollo adapter: obfuscated search + waterfall flags in body (not query)
    const apollo = createApolloEnrichmentAdapter({
      store,
      clock,
      fetchFn: fetchImpl,
      env: { APOLLO_API_KEY: "ap_k", MARKETING_LIVE_BILLING: "1" },
    });
    const sr = await apollo.searchPeople({ city: "nyc" });
    expect(sr.ok).toBe(true);
    expect(sr.candidates[0]?.fullName).toBe("Ada Lo***e");
    const camp = await store.createCampaign({
      slug: "apollo-camp",
      name: "Apollo Camp",
      city: "nyc",
      appId: "ntwrk",
      billingArmed: true,
      monthlyBudgetCents: 10_000,
      dailyCapCents: 5_000,
      maxTaskCents: 1_000,
    });
    const enriched = await apollo.enrichPerson({ campaignId: camp.id, apolloPersonId: "p_obf_1", city: "nyc" });
    expect(enriched.ok).toBe(true);
    const matchReq = reqs.find((r) => r.url.includes("/people/match"))!;
    expect(matchReq.url).not.toContain("run_waterfall_email");
    expect(JSON.parse(matchReq.body)).toMatchObject({ run_waterfall_email: false, run_waterfall_phone: false });

    // Discovery Apollo obfuscated last_name
    const apLeads = await fetchApolloSearchLeads({ fetchImpl, clock, city: "nyc", env: { APOLLO_API_KEY: "ap_k" } });
    expect(apLeads[0]?.title).toBe("Ada Lo***e");

    // GitHub discovery headers + hydration
    const ghLeads = await fetchGithubNycBuilders({ fetchImpl, clock, city: "nyc", env: { GITHUB_TOKEN: "ghp_123" } });
    expect(ghLeads[0]?.summary).toContain("Building AI agents in SoHo");
    const ghReq = reqs.find((r) => r.url.includes("api.github.com/search/users"))!;
    expect(ghReq.headers["authorization"]).toBe("Bearer ghp_123");
    expect(ghReq.headers["accept"]).toBe("application/vnd.github+json");
    expect(ghReq.headers["x-github-api-version"]).toBe("2022-11-28");

    // HN Algolia search_by_date + numericFilters + strip literal OR
    await fetchHnBuilders({ fetchImpl, clock, city: "nyc", hnQuery: "NYC OR Show HN AI" });
    await fetchHnHiringThreads({ fetchImpl, clock, city: "nyc" });
    const hnReqs = reqs.filter((r) => r.url.includes("hn.algolia.com"));
    expect(hnReqs.every((r) => r.url.includes("/api/v1/search_by_date"))).toBe(true);
    expect(hnReqs.every((r) => r.url.includes("numericFilters=created_at_i"))).toBe(true);
    expect(decodeURIComponent(hnReqs[0].url)).not.toMatch(/\bOR\b/);

    // OpenAlex passes api_key
    await fetchOpenAlexResearchers({ fetchImpl, clock, city: "nyc", env: { OPENALEX_API_KEY: "oa_secret_9" } });
    expect(reqs.at(-1)?.url).toContain("api_key=oa_secret_9");

    // SEC enforces email in User-Agent even when custom userAgent lacks one
    await fetchSecFormDVips({ fetchImpl, clock, city: "nyc", userAgent: "CustomAgent/2.0 (internal)" });
    const secUa = reqs.at(-1)?.headers["user-agent"] ?? "";
    expect(secUa).toContain("@");
    expect(secUa).not.toContain("(");

    // ClinicalTrials responsibleParty.investigatorFullName fallback
    const ctLeads = parseClinicalTrialsPis(
      {
        studies: [
          {
            protocolSection: {
              identificationModule: { nctId: "NCT999", briefTitle: "AI Diagnostics Study" },
              sponsorCollaboratorsModule: {
                responsibleParty: { investigatorFullName: "Dr. Elena Vasquez", investigatorAffiliation: "Mount Sinai" },
              },
            },
          },
        ],
      },
      new Date(BASE_MS).toISOString(),
      "nyc",
    );
    expect(ctLeads[0]?.title).toBe("Dr. Elena Vasquez (Mount Sinai)");

    // Reddit discovery uses oauth.reddit.com when token set + compliant UA
    await fetchRedditNycFeeds({ fetchImpl, clock, city: "nyc", redditSubreddits: ["nyc"], env: { REDDIT_ACCESS_TOKEN: "rd_tok" } });
    const rdReq = reqs.find((r) => r.url.includes("oauth.reddit.com"))!;
    expect(rdReq.headers["authorization"]).toBe("Bearer rd_tok");
    expect(rdReq.headers["user-agent"]).toContain("(by /u/");

    // Dating discovery reads p.firstName
    const datingLeads = await fetchDatingDiscoveryLeads({
      fetchImpl,
      clock,
      city: "nyc",
      env: { NODE_ENV: "test", MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4900" },
    });
    expect(datingLeads[0]?.title).toBe("Maya (hinge)");

    // WDA bridge uses W3C POST /session/:id/actions + parses value.sessionId
    const bridge = new DeviceBridge({
      clock,
      fetchFn: fetchImpl,
      wdaBaseUrl: "http://127.0.0.1:8100",
      env: {
        NODE_ENV: "test",
        MARKETING_LIVE_DEVICE: "1",
        MARKETING_WDA_URL: "http://127.0.0.1:8100",
        MARKETING_MOCK_BASE_URL: "http://127.0.0.1:8100",
      },
    });
    const dev = await store.upsertDevice({
      label: "iPhone Lab 1",
      platform: "ios",
      serialOrUdid: "udid-1",
      batteryPct: 65,
      tempC: 31,
      warmupDay: 20,
      status: "online",
    });
    const tap = await bridge.executeDeviceAction(
      dev,
      { kind: "wda_tap", x: 120, y: 240 },
      { leaseHolder: "ops-1", lockdown: false, targetStopped: false, wdaBaseUrl: "http://127.0.0.1:8100" },
    );
    expect(tap.ok, tap.reason).toBe(true);
    const actionsReq = reqs.find((r) => r.url.endsWith("/session/w3c_sess_1/actions"))!;
    expect(actionsReq).toBeTruthy();
    expect((JSON.parse(actionsReq.body) as { actions: Array<{ type: string }> }).actions[0]?.type).toBe("pointer");
  });
});

describe("Phase 3 P0 Server Webhook Regressions", () => {
  let server: Awaited<ReturnType<typeof createMarketingServer>>;
  let store: MemoryMarketingStore;
  let clock: SimClock;
  let sendgridPrivateKeyPem: string;
  let sendgridRawBase64PubKey: string;

  beforeAll(async () => {
    clock = new SimClock(BASE_MS);
    store = new MemoryMarketingStore({ clock });
    const kp = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    sendgridPrivateKeyPem = kp.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    sendgridRawBase64PubKey = kp.publicKey.export({ type: "spki", format: "der" }).toString("base64");

    server = await createMarketingServer({
      store,
      clock,
      port: 0,
      env: {
        NODE_ENV: "production",
        MARKETING_ENV: "prod",
        PLATFORM_HASH_KEY: "test-platform-hash-key-32bytes-min",
        MARKETING_API_TOKEN: "tok-admin-1",
        BLOOIO_WEBHOOK_SECRET: "blooio-sec",
        RESEND_WEBHOOK_SECRET: "resend-sec",
        SENDGRID_WEBHOOK_PUBLIC_KEY: sendgridRawBase64PubKey,
        POSTMARK_WEBHOOK_BASIC_USER: "pmuser",
        POSTMARK_WEBHOOK_BASIC_PASS: "pmpass",
        POSTMARK_WEBHOOK_SECRET: "pm-static-tok",
        LUMA_WEBHOOK_SECRET: "luma-sec",
        TREMENDOUS_WEBHOOK_SECRET: "trm-sec",
        TREMENDOUS_API_KEY: "trm-api-key",
      },
      discoveryFetch: async (input) => {
        await Promise.resolve();
        const url = urlOf(input);
        if (url.includes("/api/v2/rewards/rew_900")) {
          return new Response(
            JSON.stringify({ reward: { id: "rew_900", order_id: "ord_900" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({}), { status: 404 });
      },
    });
  });

  afterAll(async () => {
    await server.stop();
  });

  test("Blooio webhook parses data.contact.identifier and suppresses STOP", async () => {
    const raw = JSON.stringify({
      id: "evt_bl_1",
      type: "message.received",
      data: {
        contact: { identifier: "+12125550199" },
        text: "STOP",
      },
    });
    const ts = String(Math.floor(BASE_MS / 1000));
    const sig = createHmac("sha256", "blooio-sec").update(`${ts}.${raw}`).digest("hex");
    const res = await fetch(`${server.url}/api/webhooks/blooio`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-blooio-signature": `t=${ts},v1=${sig}`,
      },
      body: raw,
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; isStop: boolean };
    expect(json.ok).toBe(true);
    expect(json.isStop).toBe(true);
  });

  test("Resend webhook classifies email.delivery_delayed as soft bounce and parses nested data.bounce.type === Transient", async () => {
    const delayedRaw = JSON.stringify({
      type: "email.delivery_delayed",
      data: { email_id: "em_del_1", to: ["delay@example.com"], subject: "Hello" },
    });
    const delayedSig = createHmac("sha256", "resend-sec").update(delayedRaw).digest("hex");
    const delayedRes = await fetch(`${server.url}/api/webhooks/email/resend`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-webhook-signature": delayedSig },
      body: delayedRaw,
    });
    expect(delayedRes.status).toBe(200);
    const delayedJson = (await delayedRes.json()) as { processedEvents?: string[]; eventType?: string };
    expect(delayedJson.eventType).toBe("email.delivery_delayed");

    const transientRaw = JSON.stringify({
      type: "email.bounced",
      data: {
        email_id: "em_trn_1",
        to: ["soft@example.com"],
        bounce: { type: "Transient", subType: "MailboxFull", message: "Mailbox full" },
      },
    });
    const transientSig = createHmac("sha256", "resend-sec").update(transientRaw).digest("hex");
    const transientRes = await fetch(`${server.url}/api/webhooks/email/resend`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-webhook-signature": transientSig },
      body: transientRaw,
    });
    expect(transientRes.status).toBe(200);
    // Single transient soft bounce must NOT permanently suppress the recipient
    const suppressed = await store.listContactSuppressions();
    expect(suppressed.some((e) => e.reason === "hard_bounce_webhook")).toBe(false);
  });

  test("SendGrid webhook accepts raw Base64 SPKI public key without PEM armor", async () => {
    const raw = JSON.stringify({ event: "delivered", email: "ok@example.com", sg_message_id: "sg_1" });
    const ts = String(Math.floor(BASE_MS / 1000));
    const sig = sign("sha256", Buffer.from(`${ts}${raw}`, "utf8"), sendgridPrivateKeyPem).toString("base64");
    const res = await fetch(`${server.url}/api/webhooks/email/sendgrid`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-twilio-email-event-webhook-timestamp": ts,
        "x-twilio-email-event-webhook-signature": sig,
      },
      body: raw,
    });
    expect(res.status).toBe(200);
  });

  test("Postmark webhook accepts official Basic Auth and static custom token header", async () => {
    const raw = JSON.stringify({ RecordType: "Delivery", Recipient: "pm@example.com", MessageID: "pm_1" });
    const basicRes = await fetch(`${server.url}/api/webhooks/email/postmark`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from("pmuser:pmpass").toString("base64")}`,
      },
      body: raw,
    });
    expect(basicRes.status).toBe(200);

    const tokenRes = await fetch(`${server.url}/api/webhooks/email/postmark`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-postmark-webhook-token": "pm-static-tok",
      },
      body: raw,
    });
    expect(tokenRes.status).toBe(200);

    const badRes = await fetch(`${server.url}/api/webhooks/email/postmark`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-postmark-webhook-token": "wrong-tok",
      },
      body: raw,
    });
    expect(badRes.status).toBe(401);
  });

  test("Luma webhook verifies official Webhook-Signature t=...,v1=... over t.rawBody", async () => {
    const raw = JSON.stringify({
      id: "luma_evt_1",
      data: { api_id: "gst_1", email: "guest@example.com", event_api_id: "ev_1", city: "nyc" },
    });
    const ts = String(Math.floor(BASE_MS / 1000));
    const v1 = createHmac("sha256", "luma-sec").update(`${ts}.${raw}`).digest("hex");
    const res = await fetch(`${server.url}/api/webhooks/luma`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-signature": `t=${ts},v1=${v1}`,
      },
      body: raw,
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; guestId: string };
    expect(json.ok).toBe(true);
    expect(json.guestId).toMatch(/^guest:/);
  });

  test("Tremendous webhook reconciles REWARDS.DELIVERY.FAILED via reward lookup to order_id", async () => {
    const camp = await store.createCampaign({
      slug: "trm-camp",
      name: "Trm Camp",
      city: "nyc",
      appId: "friends",
      billingArmed: true,
      monthlyBudgetCents: 10_000,
      dailyCapCents: 5_000,
      maxTaskCents: 2_500,
    });
    await store.authorizeSpend({
      campaignId: camp.id,
      taskId: "task_trm_1",
      adapterId: "payouts:tremendous",
      tier: 4,
      amountCents: 1500,
      entryType: "commit",
      idempotencyKey: "trm-commit-900",
      externalRef: "ord_900",
    });
    const raw = JSON.stringify({
      event: "REWARDS.DELIVERY.FAILED",
      payload: { resource: { id: "rew_900", type: "rewards" }, meta: {} },
    });
    const sig = createHmac("sha256", "trm-sec").update(raw).digest("hex");
    const res = await fetch(`${server.url}/api/webhooks/tremendous`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "tremendous-webhook-signature": sig,
      },
      body: raw,
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; reconciled: boolean; orderId?: string };
    expect(json.ok).toBe(true);
    expect(json.reconciled).toBe(true);
    expect(json.orderId).toBe("ord_900");
  });
});
