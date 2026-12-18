// spec/browserJoin.md, "Story: Confirm my own phone"
// spec/otpLimits.md, "Story: Prove ownership of my phone"
// spec/outboundReceipt.md, "Story: Know whether a queued message reached the provider"
// spec/photoRetention.md, "Story: Add and remove photos for private matching"
// spec/externalEventBridge.md, "Story: Ingest and publish only sanctioned, anchored, capacity-safe external events"
// spec/externalEventBridge.md, "Story: Protect anchors from empty events, screen adult RSVPs, and quality-gate invites"
// spec/publicEventCatalog.md, "Story: Keep the deployed catalog current"
// spec/venueSelection.md, "Story: Maintain catalog freshness, closure quarantine, and deterministic venue scores"
// spec/automatedReview.md, "Story: Contact a member only after a recorded approval"
// spec/cloudDeliveryReceipt.md, "Story: Recover a delivery through the canonical Cloud transport"
// spec/cloudSignIn.md, "Story: Use my Cloud identity to sign in to this app"
// spec/staffSignIn.md, "Story: Start a console that holds real data only behind single sign-on"
// spec/opsAlertDispatch.md, "Story: Receive useful operations alerts without duplicate notices"
// spec/databaseRestore.md, "Story: Check a backup by restoring it into a new database"
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { importE2ePlaywright, runBrowserE2e } from "./playwright.ts";
import { attachQaProbes, OVERFLOW_CHECK_SCRIPT } from "../../tools/vibestack/vibestack/qa/evidence.ts";
import { createOps, opsConfigFromEnv, PgAlertStore, runtimeProbe, webhookPoster } from "../../deploy/backend/ops.ts";
import { assertBucketPrivate } from "../../deploy/backup/lib.ts";
import {
  dispatchLumaCreateEvent,
  dispatchMeetupCreateEvent,
  dispatchMeetupPollRsvps,
  type ExternalEventDraft,
} from "../../packages/core/src/externalEvents.ts";
import type { FallbackInfo } from "../../packages/core/src/llm.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { toAppId } from "../../packages/core/src/types.ts";
import type { NetworkRouteAuthorityV1 } from "../../packages/core/src/svc/contract.ts";
import {
  PROFILE_REVIEW_OWNER_PATH,
  parseProfileReviewOwnerProof,
  type ProfileReviewOwnerRequest,
} from "../../packages/core/src/svc/profile-review-owner.ts";
import { clefRelayClassifierFromEnv } from "../../packages/engine/src/relayClef.ts";
import { calendarSchedulingBridgeFromEnv } from "../../packages/network/service/calendar-scheduling.ts";
import { CloudChannelAdapter } from "../../packages/network/service/cloud-channel.ts";
import { importPublicEvents } from "../../packages/network/service/import-public-events.ts";
import { readLumaGuest } from "../../packages/network/service/luma-guest.ts";
import { profileReviewProofTransport } from "../../packages/network/service/profile-review-proof-transport.ts";
import { LUMA_WEBHOOK_PATH, WEBHOOK_PATH } from "../../packages/network/service/service.ts";
import type { AppId } from "../../packages/platform/src/apps.ts";
import { photoScreenFromEnv } from "../../packages/platform/src/photo-screen.ts";
import { PHOTO_CONSENT } from "../../packages/platform/src/photos.ts";
import {
  GooglePlacesNewVenueProvider,
  GooglePlacesProvider,
  YelpFusionProvider,
  YelpMcpVenueProvider,
} from "../../packages/platform/src/venue-provider.ts";
import { LumaEventsProvider } from "../../packages/platform/src/external-recs/events.ts";
import { MunicipalOpenDataProvider } from "../../packages/platform/src/external-recs/municipal.ts";
import { Browser, newPhone, pgAvailable, startStack, type TwinStack } from "./harness.ts";

const T = 180_000;

function makePng(tag: string): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    new DataView(out.buffer).setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    return out;
  };
  const parts = [
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", new Uint8Array(13)),
    chunk("IDAT", new TextEncoder().encode(`PIXELS-${tag}`)),
    chunk("IEND", new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function twinSignIn(st: TwinStack, app: AppId, phone: string, browser: Browser, code: string) {
  st.clock.advance(31_000);
  st.fleet.twilioVerify.setNextCode(code);
  const start = await st.site(app, "/api/auth/otp/start", {
    browser,
    json: { phone, turnstileToken: `valid-tok-${code}` },
  });
  expect(start.status, await start.clone().text()).toBe(200);
  const verify = await st.site(app, "/api/auth/otp/verify", {
    browser,
    json: { phone, code },
  });
  expect(verify.status, await verify.clone().text()).toBe(200);
}

async function twinJoin(
  st: TwinStack,
  app: AppId,
  phone: string,
  code: string,
  opts: { age: number; firstName: string; neighborhood?: string; about?: string; browser?: Browser },
) {
  const browser = opts.browser ?? new Browser();
  await twinSignIn(st, app, phone, browser, code);
  const info = (await (await st.site(app, "/api/app")).json()) as { consent: { version: string } };
  const res = await st.site(app, "/api/join", {
    browser,
    json: {
      firstName: opts.firstName,
      age: opts.age,
      consent: { sms: true, version: info.consent.version },
      ...(opts.neighborhood ? { neighborhood: opts.neighborhood } : {}),
      ...(opts.about ? { about: opts.about } : {}),
    },
  });
  return { browser, res, body: (await res.json()) as Record<string, unknown> };
}

describe.skipIf(!pgAvailable)("Full-stack E2E over real Postgres + real HTTP + TwinFleet", () => {
  describe("Journeys 1, 2 & 4 (Blooio + Twilio Verify + Turnstile + R2 SigV4 + Workers AI Clef + Luma + Meetup + NYC Parks)", () => {
    let st: TwinStack;
    let sql: SQL;

    beforeAll(async () => {
      st = await startStack({ twins: true, twinOtp: "twilio", twinChannel: "blooio" });
      sql = new SQL({ url: st.url, max: 2 });
    }, T);

    afterAll(async () => {
      await sql?.close();
      await st?.close();
    });

    test("Journey 1: Signup + Turnstile + Twilio Verify OTP + Blooio signed inbound webhook + outbound idempotent message & delivery receipt", async () => {
      const fleet = st.fleet!;
      const phone = newPhone();
      const browser = new Browser();

      const careerJoinRes = await st.site("career", "/join");
      expect(careerJoinRes.status).toBe(200);
      const careerJoinHtml = await careerJoinRes.text();
      expect(careerJoinHtml).toContain(`<meta name="turnstile-sitekey" content="${fleet.turnstile.defaultSiteKey}">`);
      expect(careerJoinHtml).toContain(`<meta name="turnstile-script-url" content="${fleet.turnstile.scriptUrl}">`);
      expect(careerJoinRes.headers.get("content-security-policy")).toContain(`script-src 'self' ${fleet.turnstile.server.origin};`);
      expect(careerJoinRes.headers.get("content-security-policy")).not.toContain("challenges.cloudflare.com");

      const widgetRes = await fetch(`${fleet.turnstile.scriptUrl}?render=explicit`);
      expect(widgetRes.status).toBe(200);
      expect(await widgetRes.text()).toContain("window.turnstile");

      if (runBrowserE2e) {
        const { chromium } = await importE2ePlaywright();
        const pwBrowser = await chromium.launch({ headless: true });
        const pwContext = await pwBrowser.newContext();
        try {
          await pwContext.route("https://**/*", (route: { abort(): Promise<void> }) => route.abort());
          await pwContext.route("**/_t", (route: { fulfill(opts: { status: number }): Promise<void> }) => route.fulfill({ status: 204 }));
          const page = await pwContext.newPage();
          const probes = attachQaProbes(page, { ignoreUrlPatterns: [/\/api\/me$/] });
          try {
            await page.goto(`${st.sites.career.origin}/join`);
            await page.waitForSelector(`[data-turnstile-twin][data-sitekey="${fleet.turnstile.defaultSiteKey}"]`, { state: "attached" });
            const widgetPhone = newPhone();
            fleet.twilioVerify.setNextCode("778899");
            await page.getByLabel("Mobile number").fill(widgetPhone.slice(2));
            await page.getByRole("button", { name: "Text me a code" }).click();
            await page.getByLabel(/code/i).waitFor({ timeout: 15_000 });
            const qaBundle = await probes.collect({
              storyId: 'spec/browserJoin.md, "Story: Confirm my own phone"',
              checkOverflow: true,
            });
            const overflowFindings = await page.evaluate(OVERFLOW_CHECK_SCRIPT);
            expect(qaBundle.pageErrors).toEqual([]);
            expect(qaBundle.consoleErrors).toEqual([]);
            expect(qaBundle.failedRequests).toEqual([]);
            expect(qaBundle.overflowFindings).toEqual([]);
            expect(overflowFindings).toEqual([]);
            expect(fleet.traffic("turnstile").some((t) => t.method === "GET" && t.path === "/turnstile/v0/api.js" && t.status === 200)).toBe(true);
            expect(fleet.traffic("turnstile").some((t) => t.method === "POST" && t.path === "/turnstile/v0/siteverify" && t.status === 200)).toBe(true);
            expect(fleet.traffic("twilio-verify").some((t) => t.path.endsWith("/Verifications") && t.status === 201)).toBe(true);
          } finally {
            probes.detach();
          }
        } finally {
          await pwContext.close();
          await pwBrowser.close();
        }
      }

      const noTurnstile = await st.site("friendship", "/api/auth/otp/start", { browser, json: { phone } });
      expect(noTurnstile.status).toBe(400);
      expect(await noTurnstile.json()).toMatchObject({ ok: false, error: "turnstile" });

      const failedTurnstile = await st.site("friendship", "/api/auth/otp/start", {
        browser,
        json: { phone, turnstileToken: "fail-bot" },
      });
      expect(failedTurnstile.status).toBe(400);
      expect(await failedTurnstile.json()).toMatchObject({ ok: false, error: "turnstile" });

      fleet.twilioVerify.setNextCode("654321");
      const started = await st.site("friendship", "/api/auth/otp/start", {
        browser,
        json: { phone, turnstileToken: "human-token-j1" },
      });
      expect(started.status).toBe(200);
      expect(fleet.traffic("turnstile").length).toBeGreaterThanOrEqual(2);
      expect(fleet.traffic("twilio-verify").some((t) => t.path.endsWith("/Verifications") && t.status === 201)).toBe(true);

      const badOtp = await st.site("friendship", "/api/auth/otp/verify", { browser, json: { phone, code: "000000" } });
      expect(badOtp.status).toBe(400);

      st.clock.advance(31_000);
      const resend = await st.site("friendship", "/api/auth/otp/start", {
        browser,
        json: { phone, turnstileToken: "human-token-j1-resend" },
      });
      expect(resend.status).toBe(200);
      const goodOtp = await st.site("friendship", "/api/auth/otp/verify", { browser, json: { phone, code: "654321" } });
      expect(goodOtp.status).toBe(200);
      expect(fleet.traffic("twilio-verify").some((t) => t.path.endsWith("/VerificationCheck") && t.status === 200)).toBe(true);

      const replay = await st.site("friendship", "/api/auth/otp/verify", {
        browser: new Browser(),
        json: { phone, code: "654321" },
      });
      expect(replay.status).toBe(400);
      expect(replay.headers.has("set-cookie")).toBe(false);

      const info = (await (await st.site("friendship", "/api/app")).json()) as { consent: { version: string } };
      const joined = await st.site("friendship", "/api/join", {
        browser,
        json: {
          firstName: "Elena",
          age: 29,
          consent: { sms: true, version: info.consent.version },
          attribution: {
            utmSource: "twins-e2e",
            utmMedium: "poster",
            utmCampaign: "nyc-launch",
            entrySurface: "web",
          },
        },
      });
      expect(joined.status).toBe(200);

      await vi.waitFor(async () => {
        expect(await sql`
          select app_id, is_adult_verified, utm_source, utm_medium, utm_campaign, entry_surface
          from platform.signup_attribution where utm_source = 'twins-e2e'
        `).toEqual([{
          app_id: "friendship",
          is_adult_verified: true,
          utm_source: "twins-e2e",
          utm_medium: "poster",
          utm_campaign: "nyc-launch",
          entry_surface: "web",
        }]);
      });

      const healthRes = await fetch(`${st.backendOrigin}/healthz`);
      expect(healthRes.status).toBe(200);

      await st.svc.tick();
      const outboundMsg = [...fleet.blooio.messages.values()].find((m) => m.to === phone);
      expect(outboundMsg).toBeDefined();
      const blooioSendTraffic = fleet.traffic("blooio").find((t) => t.method === "POST" && t.path === "/v4/messages" && t.status === 201);
      expect(blooioSendTraffic?.requestHeaders["idempotency-key"]).toBeTruthy();

      await fleet.blooio.advanceMessageStatus(outboundMsg!.id, "delivered");
      const receiptHook = fleet.blooio.buildWebhook({
        version: "2026-10-01",
        type: "message.delivered",
        data: { message_id: outboundMsg!.id, chat_id: outboundMsg!.chatId, protocol: "imessage" },
      });
      const receiptRes = await fetch(`${st.backendOrigin}${WEBHOOK_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...receiptHook.headers },
        body: receiptHook.rawBody,
      });
      expect(receiptRes.status).toBe(200);

      const [outboundRow] = await sql<{ status: string }[]>`
        select status from platform.outbound where provider_message_id = ${outboundMsg!.id}
      `;
      expect(outboundRow?.status).toBe("delivered");

      const inboundResult = await st.text(phone, "I enjoy bouldering and neighborhood coffee walks");
      expect(inboundResult).toBeTruthy();
      await st.svc.inboxTick();
    }, T);

    test("Journey 2: Photo upload + R2 SigV4 storage + assertBucketPrivate (R2 400) + Workers AI Clef screen/rater/relay + DELETE PHOTOS erasure", async () => {
      const fleet = st.fleet!;
      const devEnv = { PLATFORM_ENV: "dev", ...fleet.env() };

      await expect(assertBucketPrivate({ prefix: "e2e-j2", env: fleet.env() })).resolves.toBeUndefined();
      fleet.r2.setPublicLeak(fleet.r2.backupsBucket.bucket, true);
      await expect(assertBucketPrivate({ prefix: "e2e-j2", env: fleet.env() })).rejects.toThrow(/readable without credentials/);
      fleet.r2.setPublicLeak(fleet.r2.backupsBucket.bucket, false);

      const phone = newPhone();
      const { browser, res } = await twinJoin(st, "love", phone, "223344", { age: 28, firstName: "Nadia" });
      expect(res.status).toBe(200);

      const pngBytes = makePng("nadia-r2");
      const beforeClef = fleet.traffic("workers-ai").length;
      const uploadRes = await st.site("love", "/api/photos", {
        browser,
        method: "POST",
        headers: { "content-type": "image/png", "x-photo-consent": PHOTO_CONSENT.version },
        body: Buffer.from(pngBytes),
      });
      expect(uploadRes.status, await uploadRes.clone().text()).toBe(200);
      const uploaded = (await uploadRes.json()) as { ok: boolean; id: string };
      expect(uploaded.ok).toBe(true);

      const [photoRow] = await sql<{ storage_key: string }[]>`
        select storage_key from platform.photos where id = ${uploaded.id}
      `;
      expect(photoRow?.storage_key).toBeTruthy();
      expect(fleet.r2.objects(fleet.r2.photosBucket.bucket).has(`photos/${photoRow!.storage_key}`)).toBe(true);
      expect(fleet.traffic("workers-ai").length).toBeGreaterThan(beforeClef);

      const screen = photoScreenFromEnv(devEnv);
      const screenRes = await screen.screen({ bytes: pngBytes, contentType: "image/png" }, "love");
      expect(screenRes).toMatchObject({ kind: "answered" });

      const relay = clefRelayClassifierFromEnv(devEnv);
      const okRelay = await relay({ kind: "text", text: "See you at the coffee shop at 6!" });
      expect(okRelay.flags).toEqual([]);
      const scamRelay = await relay({ kind: "text", text: "Send $500 in bitcoin right now for a guaranteed investment" });
      expect(scamRelay.flags).toContain("scam");

      await st.text(phone, "DELETE PHOTOS");
      await st.svc.inboxTick();

      const listAfter = (await (await st.site("love", "/api/photos", { browser })).json()) as { photos: unknown[] };
      expect(listAfter.photos).toHaveLength(0);
      expect(fleet.r2.objects(fleet.r2.photosBucket.bucket).has(`photos/${photoRow!.storage_key}`)).toBe(false);
    }, T);

    test("Journey 4: External events — Luma create + t=,v1= webhook + guest readback, Meetup GraphQL + AUTOSCHED_CANCELLED, NYC Parks import & faults", async () => {
      const fleet = st.fleet!;
      const devEnv = { PLATFORM_ENV: "dev", ...fleet.env() };
      const startIso = new Date(st.clock.now() + 2 * 86_400_000).toISOString();
      const endIso = new Date(st.clock.now() + 2 * 86_400_000 + 7_200_000).toISOString();

      const draft: ExternalEventDraft = {
        id: "evt_e2e_luma_1",
        city: "nyc",
        platform: "luma",
        source: "official_api",
        title: "West Village Coffee & Books Hangout",
        description: "Small afternoon coffee chat for adults who love reading and local cafes.",
        venueName: "Twin Roasters Coffee",
        venueAddress: "112 MacDougal St, New York, NY 10012",
        arrivalLandmark: "By the front espresso window",
        anchorFirstName: "Sam",
        interest: "coffee and books",
        timezone: "America/New_York",
        startIso,
        endIso,
        isPublicVenue: true,
        venueWalkInCapacity: 10,
        confirmedNetworkAnchors: 1,
        confirmedNetworkTotal: 2,
        targetRoomSize: 6,
        reviewApproved: true,
        humanReviewApproved: true,
        allParticipantsAdult: true,
        hideGuestList: true,
        approvalRequired: true,
        externalCrowdDisclosed: true,
      };

      const lumaCreated = await dispatchLumaCreateEvent(draft, fleet.luma.apiKey, {
        allowLiveNetwork: true,
        env: devEnv,
        idempotencyKey: "e2e-luma-idem-1",
      });
      expect(lumaCreated.ok).toBe(true);
      if (!lumaCreated.ok) return;

      const [seededVenue] = await new GooglePlacesProvider({ env: devEnv }).searchVenues({ city: "nyc", lat: 40.73, lng: -74.0 }, st.clock.now());
      expect(seededVenue).toBeDefined();
      await st.svc.meetup.upsertVenue(seededVenue!);

      await st.svc.meetup.upsertExternalEvent({
        id: draft.id,
        city: "nyc",
        appId: "friendship",
        source: "official_api",
        platform: "luma",
        externalEventId: lumaCreated.eventExternalId,
        externalUrl: lumaCreated.eventUrl,
        title: draft.title,
        interest: draft.interest,
        description: draft.description,
        venueId: seededVenue!.id,
        startAt: Date.parse(startIso),
        endAt: Date.parse(endIso),
        confirmedNetworkAnchors: 1,
        confirmedNetworkTotal: 2,
        approvedExternalCap: lumaCreated.approvedExternalCap,
        externalCrowdDisclosed: true,
        reviewApproved: true,
        status: "published",
      });

      fleet.luma.registerGuest({
        id: "gst_e2e_1",
        event_id: lumaCreated.eventExternalId,
        approval_status: "pending_approval",
        phone_number: "+12125550911",
        user_first_name: "Casey",
        user_name: "Casey Lin",
        registration_answers: [
          { question_id: "adult_18_plus", question_type: "text", label: "Are you 18+?", value: "Yes, 27" },
          { question_id: "interest_detail", question_type: "text", label: "What brings you?", value: "Neighborhood coffee and fiction" },
        ],
      });

      const wh = fleet.luma.buildWebhook({
        format: "provider",
        type: "guest.registered",
        data: {
          id: "gst_e2e_1",
          event: { id: lumaCreated.eventExternalId },
          approval_status: "pending_approval",
          user_first_name: "Casey",
          registration_answers: [
            { question_id: "adult_18_plus", label: "Are you 18+?", value: "Yes, 27" },
            { question_id: "interest_detail", label: "Interest", value: "Neighborhood coffee and fiction" },
          ],
        },
      });
      const badWh = await fetch(`${st.backendOrigin}${LUMA_WEBHOOK_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", "webhook-signature": wh.signatureHeader },
        body: `${wh.rawBody} `,
      });
      expect(badWh.status).toBe(401);

      const goodWh = await fetch(`${st.backendOrigin}${LUMA_WEBHOOK_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", "webhook-signature": wh.signatureHeader },
        body: wh.rawBody,
      });
      expect(goodWh.status, await goodWh.clone().text()).toBe(200);

      const guestRead = await readLumaGuest({
        eventId: lumaCreated.eventExternalId,
        guestId: "gst_e2e_1",
        apiKey: fleet.luma.apiKey,
        nowMs: st.clock.now(),
        env: devEnv,
      });
      expect(guestRead).toMatchObject({ kind: "guest", status: "pending_approval", phone: "+12125550911" });

      const meetupCreated = await dispatchMeetupCreateEvent(
        { ...draft, id: "evt_e2e_meetup_1", platform: "meetup" },
        "nyc-friendship",
        fleet.meetup.oauthAccessToken,
        { allowLiveNetwork: true, env: devEnv },
      );
      expect(meetupCreated.ok).toBe(true);
      if (!meetupCreated.ok) return;

      fleet.meetup.addRsvp(meetupCreated.eventExternalId, {
        id: "rsvp_e2e_1",
        status: "YES",
        updated: new Date(st.clock.now()).toISOString(),
        member: { id: "mem_e2e_1", name: "Devon Park" },
        answerText: "Yes 30, love espresso bars and indie bookstores",
      });
      const poll1 = await dispatchMeetupPollRsvps(meetupCreated.eventExternalId, fleet.meetup.oauthAccessToken, {
        allowLiveNetwork: true,
        env: devEnv,
      });
      expect(poll1.ok && !poll1.poll.cancelled && poll1.poll.rsvps.length === 1).toBe(true);

      fleet.meetup.setEventStatus(meetupCreated.eventExternalId, "AUTOSCHED_CANCELLED");
      const poll2 = await dispatchMeetupPollRsvps(meetupCreated.eventExternalId, fleet.meetup.oauthAccessToken, {
        allowLiveNetwork: true,
        env: devEnv,
      });
      expect(poll2.ok && poll2.poll.cancelled).toBe(true);

      const imported = await importPublicEvents(sql, st.clock, fetch, devEnv);
      expect(imported).toEqual({ published: true, events: 2 });
      const storedEvents = await sql<{ source_id: string }[]>`select source_id from network.public_events order by source_id`;
      expect(storedEvents.map((r) => r.source_id)).toEqual(["900001", "900002"]);

      for (const mode of ["content_range", "redirect", "conflicting_duplicate"] as const) {
        fleet.publicEvents.setFaultMode(mode);
        st.clock.advance(60_000);
        await expect(importPublicEvents(sql, st.clock, fetch, devEnv)).rejects.toThrow();
      }
      fleet.publicEvents.setFaultMode("none");

      const lumaCalRes = await new LumaEventsProvider().fetchCandidates(
        { city: "nyc", domain: "friendship", kind: "ExtPublicEvent", publicTags: ["coffee"], audienceCeiling: "AudienceAdult18", limit: 5 },
        {
          clock: st.clock,
          env: { ...st.twinEnv, LUMA_WEB_BASE_URL: undefined, LUMA_PUBLIC_CITY_DISCOVERY: "0" },
          allowLiveNetwork: true,
          userAgent: "ntwrk-e2e-twins",
          timeoutMs: 5_000,
          maxResponseBytes: 512 * 1024,
        },
      );
      expect(lumaCalRes.ok).toBe(true);
      expect(lumaCalRes.candidates.length).toBeGreaterThanOrEqual(1);

      const muniProvider = new MunicipalOpenDataProvider();
      for (const city of ["nyc", "sf", "la", "chicago", "miami"] as const) {
        const muniRes = await muniProvider.fetchCandidates(
          { city, domain: "friendship", kind: "ExtPublicMunicipalEvent", publicTags: [], audienceCeiling: "AudienceAllAges", limit: 3 },
          {
            clock: st.clock,
            env: st.twinEnv,
            allowLiveNetwork: true,
            userAgent: "ntwrk-e2e-twins",
            timeoutMs: 5_000,
            maxResponseBytes: 512 * 1024,
          },
        );
        expect(muniRes.ok).toBe(true);
        expect(muniRes.candidates.length).toBeGreaterThanOrEqual(1);
      }
    }, T);
  });

  describe("Journey 3 (Matchmaking + Google Places/Yelp Venues + Surplus 503->OpenAI Fallback + Eliza Cloud Delivery/Receipt/422)", () => {
    let st: TwinStack;
    let sql: SQL;
    const fallbacks: FallbackInfo[] = [];

    beforeAll(async () => {
      st = await startStack({
        twins: true,
        twinOtp: "twilio",
        twinChannel: "eliza_cloud",
        twinFallbackCollector: (info) => fallbacks.push(info),
      });
      sql = new SQL({ url: st.url, max: 2 });
    }, T);

    afterAll(async () => {
      await sql?.close();
      await st?.close();
    });

    test("Journey 3: Venues lookup & closure + Surplus 503->OpenAI fallback review judge + Eliza Cloud delivery, receipt & 422 absence", async () => {
      const fleet = st.fleet!;
      const devEnv = { PLATFORM_ENV: "dev", ...fleet.env() };

      expect(st.svc.venueProvider).toBeDefined();
      const gProvider = new GooglePlacesProvider({ env: devEnv });
      const gVenues = await gProvider.searchVenues({ city: "nyc", lat: 40.73, lng: -74.0 }, st.clock.now());
      const gCafe = gVenues.find((v) => v.googlePlaceId === "ChIJ_twin_nyc_cafe_01")!;
      expect((await gProvider.verifyVenueOpen(gCafe, st.clock.now())).status).toBe("operational");
      fleet.venues.setGoogleStatus("ChIJ_twin_nyc_cafe_01", "CLOSED_PERMANENTLY", false);
      expect((await gProvider.verifyVenueOpen(gCafe, st.clock.now())).status).toBe("closed_permanent");

      const yProvider = new YelpFusionProvider({ env: devEnv });
      const yVenues = await yProvider.searchVenues({ city: "nyc", lat: 40.73, lng: -74.0 }, st.clock.now());
      const yCafe = yVenues.find((v) => v.yelpId === "twin-yelp-cafe-01")!;
      expect((await yProvider.verifyVenueOpen(yCafe, st.clock.now())).status).toBe("operational");
      fleet.venues.setYelpClosed("twin-yelp-cafe-01", true, false);
      expect((await yProvider.verifyVenueOpen(yCafe, st.clock.now())).status).toBe("closed_permanent");

      const gNew = new GooglePlacesNewVenueProvider({ env: st.twinEnv, clock: st.clock });
      const gNewVenues = await gNew.searchVenues({ city: "nyc", lat: 40.73, lng: -74.0 }, st.clock.now());
      const gNewBook = gNewVenues.find((v) => v.googlePlaceId === "ChIJ_twin_nyc_book_02")!;
      expect(gNewBook?.allAges).toBe(true);

      const yMcp = new YelpMcpVenueProvider({ env: st.twinEnv, clock: st.clock });
      const yBakery = yVenues.find((v) => v.yelpId === "twin-yelp-bakery-02")!;
      const ySignals = await yMcp.getVenueTiebreakSignals(yBakery);
      expect(ySignals?.goodForGroups).toBe(true);

      const p1 = newPhone();
      const p2 = newPhone();
      expect((await twinJoin(st, "friendship", p1, "331122", { age: 29, firstName: "Maya", neighborhood: "Williamsburg" })).res.status).toBe(200);
      expect((await twinJoin(st, "friendship", p2, "442233", { age: 30, firstName: "Liam", neighborhood: "Williamsburg" })).res.status).toBe(200);

      for (const phone of [p1, p2]) {
        await st.text(phone, "I want to find people to go bouldering with this weekend and play board games.");
        await st.text(phone, "Weekends mostly, I live in Williamsburg.");
        await st.text(phone, "One-on-one is great.");
      }

      const members = await sql<{ member_id: string }[]>`
        select member_id from platform.memberships where app_id = 'friendship'
      `;
      for (const row of members) {
        for (const check of ["age", "liveness"]) {
          expect((await st.staff(`/apps/friendship/members/${row.member_id}/verify`, { check, result: "pass", note: "e2e twin check" })).status).toBe(200);
        }
      }

      expect((await st.staff("/apps/friendship/matching", { on: true })).status).toBe(200);
      await st.text(p1, "Find me someone to go bouldering with in Williamsburg this Saturday afternoon");
      for (const rt of st.svc.runtimes.values()) await rt.tick();

      fleet.fault("llm-surplus", { status: 503, times: 1 });
      const beforeFallbacks = fallbacks.length;
      await st.svc.reviewJudgeTick();

      expect(fallbacks.length).toBeGreaterThan(beforeFallbacks);
      expect(fleet.traffic("llm-surplus").some((t) => t.status === 503)).toBe(true);
      expect(fleet.traffic("llm-openai").some((t) => t.status === 200)).toBe(true);

      for (const rt of st.svc.runtimes.values()) await rt.tick();
      expect(fleet.elizaCloud.deliveries.size).toBeGreaterThan(0);

      const firstDelivery = [...fleet.elizaCloud.deliveries.values()][0]!;
      const deliveryApp = toAppId(firstDelivery.request.app);
      if (!deliveryApp) throw new Error("Unknown Cloud delivery app");
      const cloudAdapter = new CloudChannelAdapter({
        app: deliveryApp,
        from: fleet.blooio.defaultLine,
        origin: fleet.elizaCloud.origin,
        secret: fleet.elizaCloud.serviceSecret,
        clock: st.clock,
        env: devEnv,
      });
      const provider = (cloudAdapter as unknown as {
        o: { provider: { receipt: (r: Record<string, unknown>) => Promise<Record<string, unknown>> } };
      }).o.provider;

      const receipt = await provider.receipt({
        to: firstDelivery.request.to,
        text: firstDelivery.request.text,
        idempotencyKey: firstDelivery.id,
        context: {
          id: firstDelivery.id,
          app: deliveryApp,
          memberId: firstDelivery.request.memberId,
          kind: "proactive",
          createdAt: Date.parse(firstDelivery.acceptedAt),
        },
      });
      expect(receipt.providerMessageId).toBe(firstDelivery.providerMessageIds[0]);

      await expect(
        provider.receipt({
          to: firstDelivery.request.to,
          text: "Absent delivery",
          idempotencyKey: "dlv_absent_e2e",
          context: {
            id: "dlv_absent_e2e",
            app: deliveryApp,
            memberId: firstDelivery.request.memberId,
            kind: "proactive",
            createdAt: st.clock.now(),
          },
        }),
      ).rejects.toMatchObject({ code: "not_found", status: 422 });
    }, T);
  });

  describe("Journey 5 (Eliza Cloud SSO + Profile-Review Proof + HTTPS Calendar Preload + CF Access JWKS + Ops/Backup Webhooks)", () => {
    let st: TwinStack;
    let sql: SQL;

    beforeAll(async () => {
      st = await startStack({ twins: true, twinCloudAuthApp: "career" });
      sql = new SQL({ url: st.url, max: 2 });
    }, T);

    afterAll(async () => {
      await sql?.close();
      await st?.close();
    });

    test("Journey 5: Eliza Cloud SSO auth, profile-review proof, HTTPS calendar preload, CF Access JWKS, and Ops/Backup webhooks", async () => {
      const fleet = st.fleet!;
      const cloud = fleet.elizaCloud;
      const browser = new Browser();

      const modeRes = await st.site("career", "/api/auth/mode", { browser });
      expect(modeRes.status).toBe(200);
      expect(await modeRes.json()).toEqual({ mode: "cloud" });

      const startRes = await st.site("career", "/api/auth/cloud/start", { browser, json: { returnPath: "/join" } });
      expect(startRes.status).toBe(200);
      const authUrl = new URL(((await startRes.json()) as { url: string }).url);
      expect(authUrl.origin).toBe(cloud.origin);

      const phone = newPhone();
      authUrl.searchParams.set("auto", "1");
      authUrl.searchParams.set("phone", phone);
      const login = await fetch(authUrl, { redirect: "manual" });
      expect(login.status).toBe(303);
      const callback = new URL(login.headers.get("location")!);
      expect(callback.origin).toBe(authUrl.searchParams.get("networkSite"));
      const cbRes = await st.site("career", callback.pathname + callback.search, { browser });
      expect(cbRes.status).toBe(303);

      const meOk = await st.site("career", "/api/me", { browser });
      expect(meOk.status).toBe(200);

      cloud.revokeLogin(phone);
      const meRevoked = await st.site("career", "/api/me", { browser });
      expect(meRevoked.status).toBe(401);

      const proofCall = profileReviewProofTransport({
        origin: cloud.origin,
        secret: cloud.serviceSecret,
        now: () => st.clock.now(),
        development: true,
      });
      const authority: NetworkRouteAuthorityV1 = {
        version: 1,
        routeId: "route-e2e-5",
        generation: "gen-1",
        audience: "network-e2e",
        realmId: "realm-1",
      };
      const ownerReq: ProfileReviewOwnerRequest = {
        version: 1,
        channel: "blooio",
        messageId: "msg_e2e_owner_5",
        app: "career",
        memberId: "m_e2e_5",
        batchId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        action: "preview",
        commandSha256: createHash("sha256").update("preview").digest("hex"),
        networkAuthority: authority,
        requestNonce: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      };
      const ownerOut = await proofCall(PROFILE_REVIEW_OWNER_PATH, "e2e-pr-owner-5", ownerReq);
      expect(ownerOut).not.toBeNull();
      expect(parseProfileReviewOwnerProof(ownerOut!.value, ownerReq, ownerOut!.selectorSha256, ownerOut!.now)).toBeDefined();

      const busyStart = st.clock.now() + 3_600_000;
      const busyEnd = busyStart + 1_800_000;
      cloud.setCalendarBusy("m_e2e_5", [{ start: busyStart, end: busyEnd }]);
      const calBridge = calendarSchedulingBridgeFromEnv(
        {
          PLATFORM_ENV: "dev",
          NETWORK_CLOUD_DELIVERY_ORIGIN: cloud.httpsOrigin,
          NETWORK_CALENDAR_FREE_BUSY_SECRET: cloud.calendarSecret,
          SERVICE_TURN_SECRET: cloud.serviceSecret,
        },
        () => st.clock.now(),
        fleet.tls.fetch,
      );
      expect(calBridge).toBeDefined();
      const calObs = await calBridge!.load({
        app: "career",
        personId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        memberId: "m_e2e_5",
      });
      expect(calObs).toBeDefined();
      expect((calObs!.observation as { busy: unknown }).busy).toEqual([{ start: busyStart, end: busyEnd }]);

      const verifier = st.accessVerifier!;
      const validJwt = await fleet.cfAccess.mintJwt({ email: "ops@ntwrk.party", amr: ["mfa", "pwd"] });
      expect(await verifier.verify(validJwt)).toMatchObject({ email: "ops@ntwrk.party", secondFactor: true });

      const forgedJwt = await fleet.cfAccess.forgeJwt({ email: "attacker@ntwrk.party" });
      expect(await verifier.verify(forgedJwt)).toEqual({ error: "bad signature" });

      const nextKid = await fleet.cfAccess.rotateKey(false);
      st.clock.advance(45_000);
      const rotatedJwt = await fleet.cfAccess.mintJwt({ email: "ops@ntwrk.party", kid: nextKid });
      expect(await verifier.verify(rotatedJwt)).toMatchObject({ email: "ops@ntwrk.party" });
      expect(await verifier.verify(validJwt)).toEqual({ error: "unknown signing key" });

      const alertPoster = webhookPoster(fleet.webhooksSink.alertWebhookUrl);
      expect(await alertPoster({ text: "e2e alert", source: "the-network-backend", env: "dev", alerts: [] })).toBe(true);
      expect(fleet.webhooksSink.alerts).toHaveLength(1);

      const opsConfig = opsConfigFromEnv(st.twinEnv, {
        env: "dev",
        build: "e2e-twins",
        deployed: false,
        warn: () => {},
      });
      const ops = createOps({
        config: opsConfig,
        probes: () => [...st.svc.runtimes.values()].map(runtimeProbe),
        store: new PgAlertStore(sql),
        now: () => st.clock.now(),
        log: { info() {}, warn() {}, error() {} },
      });
      await ops.tick();
      expect(fleet.webhooksSink.opsHeartbeats.length).toBeGreaterThanOrEqual(1);

      const backupHb = await fleet.tls.fetch(fleet.webhooksSink.backupHeartbeatUrl);
      expect(backupHb.status).toBe(204);
      expect(fleet.webhooksSink.backupHeartbeats).toHaveLength(1);
      await expect(fetch(fleet.webhooksSink.backupHeartbeatUrl)).rejects.toThrow();
    }, T);
  });
});
