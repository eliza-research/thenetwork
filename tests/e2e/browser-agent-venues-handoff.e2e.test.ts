// spec/venueSelection.md, "Story: Enforce hard venue eligibility and attendee red lines"
// spec/venueBookingLink.md, "Story: Find the venue’s booking page for my meeting"
// spec/cloudSignIn.md, "Story: Use my Cloud identity to sign in to this app"
// spec/automatedReview.md, "Story: Contact a member only after a recorded approval"
import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { LeakGuard, SimClock } from "../../packages/core/src/index.ts";
import { serveHttp, type HttpServer } from "../../packages/core/src/runtime/http.ts";
import {
  buildVenueReservationDeepLink,
  GooglePlacesNewVenueProvider,
} from "../../packages/platform/src/venue-provider.ts";
import { buildMockServicesEnv } from "@vibestack/thenetwork/twin-env.ts";
import { startEmulatorProcess, type EmulatorProcess } from "@vibestack/thenetwork/process.ts";
import { DEFAULT_CLOUD_STAGING_TOKEN } from "@vibestack/thenetwork/services/cloud-auth.ts";
import { createTwinFetch } from "@vibestack/thenetwork/twin-fetch.ts";
import {
  BrowserAgentRunner,
  loadPlaywrightModule,
  type PlaywrightBrowserLike,
} from "@vibestack/thenetwork/browser-agent.ts";

const runBrowserSuite =
  Boolean(process.env.PLAYWRIGHT_MODULE) || process.env.REQUIRE_BROWSER_AGENTS === "1";
const describeBrowser = runBrowserSuite ? describe : describe.skip;

describeBrowser("Browser Agent E2E — Google Places Closure Quarantine, Reservation Deep-Links & Cloud SSO PKCE Handoff", () => {
  let mock: EmulatorProcess;
  let callbackServer: HttpServer;
  let clock: SimClock;
  let browser: PlaywrightBrowserLike;
  const capturedCallbacks: Array<{ code: string | null; state: string | null; error: string | null }> = [];

  beforeAll(async () => {
    clock = new SimClock(Date.UTC(2026, 10, 15, 16, 0, 0));
    callbackServer = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const u = new URL(req.url);
        if (u.pathname === "/api/auth/cloud/callback") {
          const code = u.searchParams.get("code");
          const state = u.searchParams.get("state");
          const error = u.searchParams.get("error");
          capturedCallbacks.push({ code, state, error });
          return new Response(
            `<!doctype html><html lang="en"><body><main><h1>Cloud Sign-In Complete</h1><p data-code="${code ?? ""}" data-state="${state ?? ""}">Callback received</p></main></body></html>`,
            { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });
    mock = await startEmulatorProcess({ startMs: clock.now(), seed: 505 });
    const pw = await loadPlaywrightModule();
    browser = await pw.chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-gpu"] });
  });

  afterAll(async () => {
    await browser?.close();
    await mock?.stop(true);
    await callbackServer?.stop(true);
  });

  beforeEach(async () => {
    capturedCallbacks.length = 0;
    const res = await fetch(`${mock.url}/_mock/seed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset: true, profile: "default", cities: ["nyc", "sf", "la"] }),
    });
    expect(res.ok).toBe(true);
  });

  it("quarantines a temporarily closed Google Places venue and pivots to an operational backup, plus validates zero-scrape reservation deep-links", async () => {
    // 1. Direct X-Goog-FieldMask enforcement check on Google Places API (New) twin
    const maskedRes = await fetch(`${mock.url}/google/places/v1/places/gp_nyc_bleecker_roasters`, {
      headers: {
        "x-goog-api-key": "mock-twin-google-places-key",
        "x-goog-fieldmask": "id,businessStatus,currentOpeningHours.openNow",
      },
    });
    expect(maskedRes.ok).toBe(true);
    const maskedPlace = (await maskedRes.json()) as Record<string, unknown>;
    expect(maskedPlace.id).toBe("gp_nyc_bleecker_roasters");
    expect(maskedPlace.businessStatus).toBe("OPERATIONAL");
    expect(maskedPlace.formattedAddress).toBeUndefined();

    // 2. Real GooglePlacesNewVenueProvider search -> finds operational NYC venues
    const provider = new GooglePlacesNewVenueProvider({
      baseUrl: `${mock.url}/google/places`,
      apiKey: "mock-twin-google-places-key",
      clock,
    });
    expect(provider.isConfigured()).toBe(true);

    const candidates = await provider.searchVenues(
      { city: "nyc", lat: 40.7284, lng: -74.0001, radiusMeters: 12_000, limit: 10 },
      clock.now(),
    );
    const primary = candidates.find((v) => v.id === "gplaces-gp_nyc_bleecker_roasters");
    const backup = candidates.find((v) => v.id === "gplaces-gp_nyc_prospect_books");
    expect(primary).toBeDefined();
    expect(backup).toBeDefined();

    // Primary initially operational
    const openBefore = await provider.verifyVenueOpen(primary!, clock.now());
    expect(openBefore.status).toBe("operational");

    // 3. Toggle primary venue CLOSED_TEMPORARILY via runtime control plane
    const closeRes = await fetch(`${mock.url}/_mock/venues/gp_nyc_bleecker_roasters/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "CLOSED_TEMPORARILY", openNow: false }),
    });
    expect(closeRes.ok).toBe(true);
    expect(await closeRes.json()).toMatchObject({
      ok: true,
      placeId: "gp_nyc_bleecker_roasters",
      businessStatus: "CLOSED_TEMPORARILY",
      openNow: false,
    });

    // 4. Live pre-recommend open check quarantines primary and selects operational backup
    const openAfter = await provider.verifyVenueOpen(primary!, clock.now());
    expect(openAfter.status).toBe("closed_temporary");
    expect(openAfter.isOpenNow).toBe(false);

    const backupStatus = await provider.verifyVenueOpen(backup!, clock.now());
    expect(backupStatus.status).toBe("operational");
    expect(backupStatus.isOpenNow).toBe(true);

    // 5. Reservation deep-links (Resy & OpenTable) are pure URL builders with zero scraping
    const resyLink = buildVenueReservationDeepLink({
      provider: "resy",
      city: "nyc",
      slug: "canal-corner-kitchen",
      partySize: 2,
      startMs: clock.now() + 24 * 3_600_000,
    });
    expect(resyLink).toBeDefined();
    expect(resyLink!.url).toMatch(/^https:\/\/resy\.com\/cities\/ny\/canal-corner-kitchen\?date=2026-11-16&seats=2$/);

    const otLink = buildVenueReservationDeepLink({
      provider: "opentable",
      city: "nyc",
      slug: "canal-corner-kitchen-new-york",
      partySize: 4,
      startMs: clock.now() + 24 * 3_600_000,
    });
    expect(otLink).toBeDefined();
    expect(otLink!.url).toMatch(/^https:\/\/www\.opentable\.com\/r\/canal-corner-kitchen-new-york\?covers=4&dateTime=/);

    // Reject path traversal / injection attempts
    expect(buildVenueReservationDeepLink({ provider: "resy", city: "nyc", slug: "../evil" })).toBeUndefined();
    expect(buildVenueReservationDeepLink({ provider: "opentable", city: "nyc", slug: "bad?x=1" })).toBeUndefined();
  });

  it("completes the full /cloud/authorize PKCE S256 SSO redirect, exchange, replay rejection, and proof validation in real Chromium", async () => {
    const codeVerifier = "pkce_deterministic_verifier_for_browser_agent_test_2026";
    const challenge = createHash("sha256").update(codeVerifier).digest("hex");
    const oauthState = "state_browser_agent_505";

    const authorizeUrl = new URL(`${mock.url}/cloud/authorize`);
    authorizeUrl.searchParams.set("challenge", challenge);
    authorizeUrl.searchParams.set("state", oauthState);
    authorizeUrl.searchParams.set("networkSite", callbackServer.url.origin);
    authorizeUrl.searchParams.set("phone", "+12125550170");

    const agent = await BrowserAgentRunner.launch({ browser, clock });
    try {
      const nav = await agent.browser_navigate(authorizeUrl.toString());
      expect(nav).toMatchObject({ ok: true, status: "ok", httpStatus: 200 });

      const consentSnap = await agent.browser_snapshot();
      expect(consentSnap.status).toBe("ready");
      expect(consentSnap.ariaTree).toContain("Sign in with Eliza Cloud");
      expect(consentSnap.ariaTree).toContain("Approve Cloud Sign-In");

      // Approve Cloud Sign-In in real Chromium -> 303 redirect to callbackServer
      await agent.browser_click({ role: "button", name: "Approve Cloud Sign-In" });

      const afterSnap = await agent.browser_snapshot();
      expect(afterSnap.url.startsWith(`${callbackServer.url.origin}/api/auth/cloud/callback`)).toBe(true);
      expect(afterSnap.ariaTree).toContain("Cloud Sign-In Complete");

      expect(capturedCallbacks).toHaveLength(1);
      const cb = capturedCallbacks[0]!;
      expect(cb.error).toBeNull();
      expect(cb.state).toBe(oauthState);
      expect(cb.code).toMatch(/^enso_[0-9a-f]{64}$/);

      // Exchange PKCE code + verifier for delegation proof
      const cloudHeaders = { "content-type": "application/json", authorization: `Bearer ${DEFAULT_CLOUD_STAGING_TOKEN}` };
      const exchangeRes = await fetch(`${mock.url}/cloud/api/auth/sso-bridge/network-exchange`, {
        method: "POST",
        headers: cloudHeaders,
        body: JSON.stringify({ code: cb.code, codeVerifier }),
      });
      expect(exchangeRes.status).toBe(200);
      const exchanged = (await exchangeRes.json()) as {
        proof: string;
        e164: string;
        userId: string;
      };
      expect(exchanged.proof).toMatch(/^ensd_[0-9a-f]{64}$/);
      expect(exchanged.e164).toBe("+12125550170");

      // Single-use code replay must fail with HTTP 401
      const replayRes = await fetch(`${mock.url}/cloud/api/auth/sso-bridge/network-exchange`, {
        method: "POST",
        headers: cloudHeaders,
        body: JSON.stringify({ code: cb.code, codeVerifier }),
      });
      expect(replayRes.status).toBe(401);

      // Validate issued delegation proof
      const validateRes = await fetch(`${mock.url}/cloud/api/auth/sso-bridge/network-validate`, {
        method: "POST",
        headers: cloudHeaders,
        body: JSON.stringify({ proof: exchanged.proof }),
      });
      expect(validateRes.status).toBe(200);
      expect(await validateRes.json()).toMatchObject({
        ok: true,
        identity: { userId: exchanged.userId, e164: "+12125550170" },
      });

      expect(agent.getStats().externalRequestsBlocked).toBe(0);
      expect(agent.getStats().clicksOnCaptcha).toBe(0);
    } finally {
      await agent.close();
    }
  });

  it("executes full Luma /web/events/luma RSVP -> Twilio Verify v2 OTP -> ReviewJudge LLM twin -> Blooio v4 send handoff", async () => {
    const memberPhone = "+12125550166";
    const twilio = buildMockServicesEnv(mock.url);
    const serviceSid = twilio.TWILIO_VERIFY_SERVICE_SID;
    const twinFetch = createTwinFetch({ mockBaseUrl: mock.url, strict: true, env: { NODE_ENV: "test" } });

    const agent = await BrowserAgentRunner.launch({ browser, clock });
    try {
      // 1. Real Chromium Luma RSVP submission
      const navLuma = await agent.browser_navigate(`${mock.url}/web/events/luma/e/evt_nyc_luma_01`);
      expect(navLuma.ok).toBe(true);
      await agent.browser_type({ name: "name" }, "Maya Lin");
      await agent.browser_type({ name: "email" }, "maya.lin@ntwrk.local");
      await agent.browser_type({ name: "phone" }, memberPhone);
      await agent.browser_click('input[name="adult_18_plus"]');
      await agent.browser_type({ name: "interest_detail" }, "Joining the NYC distributed systems salon.");
      await agent.browser_click({ role: "button", name: "Request to Join" });

      const rsvpSnap = await agent.browser_snapshot();
      expect(rsvpSnap.ariaTree).toContain("RSVP submitted");

      // 2. Twilio Verify v2 phone OTP challenge & verification through verify.twilio.com
      const twilioAuth = `Basic ${btoa(`${twilio.TWILIO_ACCOUNT_SID}:${twilio.TWILIO_AUTH_TOKEN}`)}`;
      const verifyStartRes = await twinFetch(`https://verify.twilio.com/v2/Services/${serviceSid}/Verifications`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: twilioAuth,
        },
        body: new URLSearchParams({ To: memberPhone, Channel: "sms" }).toString(),
      });
      expect(verifyStartRes.status).toBe(201);
      const started = (await verifyStartRes.json()) as { sid: string; status: string };
      expect(started.status).toBe("pending");

      const twilioStateRes = await fetch(`${mock.url}/_mock/state/twilio`);
      expect(twilioStateRes.ok).toBe(true);
      const twilioState = (await twilioStateRes.json()) as {
        messages: Array<{ sid: string; otp_code?: string; to?: string }>;
      };
      const otpEntry = twilioState.messages.find((m) => m.sid === started.sid);
      expect(otpEntry?.otp_code).toMatch(/^\d{6}$/);

      const verifyCheckRes = await twinFetch(`https://verify.twilio.com/v2/Services/${serviceSid}/VerificationCheck`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: twilioAuth,
        },
        body: new URLSearchParams({ To: memberPhone, Code: otpEntry!.otp_code! }).toString(),
      });
      expect(verifyCheckRes.status).toBe(200);
      expect(await verifyCheckRes.json()).toMatchObject({ status: "approved", valid: true });

      // 3. ReviewJudge LLM twin approval (explanation written before verdict)
      const scriptRes = await fetch(`${mock.url}/_mock/llm/script`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          matchSubstring: "ReviewJudge",
          content: JSON.stringify({
            explanation: "Both members are verified adults in NYC with aligned interest in systems engineering at an operational public cafe.",
            verdict: "approve",
          }),
        }),
      });
      expect(scriptRes.status).toBe(201);

      const judgeRes = await twinFetch("https://api.surplusintelligence.ai/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer twin-surplus" },
        body: JSON.stringify({
          model: "gpt-6-luna",
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: "ReviewJudge: write explanation before verdict JSON." },
            { role: "user", content: "Evaluate adult NYC event introduction for Maya Lin after Luma RSVP and verified phone." },
          ],
        }),
      });
      expect(judgeRes.status).toBe(200);
      const judgeBody = (await judgeRes.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const parsedVerdict = JSON.parse(judgeBody.choices?.[0]?.message?.content ?? "{}") as {
        explanation?: string;
        verdict?: string;
      };
      expect(parsedVerdict.explanation).toBeTruthy();
      expect(parsedVerdict.verdict).toBe("approve");

      // 4. LeakGuard check + Blooio v4 outbound intro send through api.blooio.com
      const outboundText = "Hi Maya! Your spot for the NYC systems salon is confirmed — let me know if you want a quick intro beforehand.";
      const guard = new LeakGuard({ canaries: ["CANARY-SECRET-505"], contacts: true });
      expect(guard.check(outboundText)).toEqual([]);

      const blooioRes = await twinFetch("https://api.blooio.com/v4/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer blooio-twin",
          "idempotency-key": "handoff-e2e-maya-01",
        },
        body: JSON.stringify({ to: memberPhone, text: outboundText }),
      });
      expect(blooioRes.status).toBeGreaterThanOrEqual(200);
      expect(blooioRes.status).toBeLessThan(300);

      const blooioState = (await (await fetch(`${mock.url}/_mock/state/blooio`)).json()) as {
        messages: Array<{ to?: string; text?: string }>;
      };
      expect(blooioState.messages.some((m) => m.text === outboundText)).toBe(true);
      expect(agent.getStats().externalRequestsBlocked).toBe(0);
      expect(agent.getStats().clicksOnCaptcha).toBe(0);
    } finally {
      await agent.close();
    }
  });
});
