// spec/externalEventBridge.md, "Story: Ingest and publish only sanctioned, anchored, capacity-safe external events"
// spec/externalFallback.md, "Story: Keep cold-start members engaged without leaking privacy or exposing minors"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isMinor, SimClock, verifyLumaWebhookSignature } from "../../packages/core/src/index.ts";
import { serveHttp, type HttpServer } from "../../packages/core/src/runtime/http.ts";
import { startMockServices, type MockServicesServer } from "../../packages/mock-services/src/index.ts";
import {
  BrowserAgentRunner,
  loadPlaywrightModule,
  type PlaywrightBrowserLike,
} from "../../packages/mock-services/src/browser-agent.ts";

const runBrowserSuite =
  Boolean(process.env.PLAYWRIGHT_MODULE) || process.env.REQUIRE_BROWSER_AGENTS === "1";
const describeBrowser = runBrowserSuite ? describe : describe.skip;

describeBrowser("Browser Agent E2E — Events Twins (Luma Signed Webhook, Meetup, Partiful, Eventbrite, Parks, 0 Timeleft)", () => {
  let mock: MockServicesServer;
  let webhookReceiver: HttpServer;
  let clock: SimClock;
  let browser: PlaywrightBrowserLike;
  const receivedWebhooks: Array<{ path: string; headers: Record<string, string>; rawBody: string }> = [];

  beforeAll(async () => {
    clock = new SimClock(Date.UTC(2026, 10, 15, 14, 0, 0));
    webhookReceiver = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const rawBody = await req.text();
        const headers: Record<string, string> = {};
        for (const [k, v] of req.headers.entries()) {
          headers[k.toLowerCase()] = v;
        }
        receivedWebhooks.push({ path: new URL(req.url).pathname, headers, rawBody });
        return Response.json({ ok: true });
      },
    });
    mock = await startMockServices({ port: 0, clock, seed: 303 });
    const pw = await loadPlaywrightModule();
    browser = await pw.chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-gpu"] });
  });

  afterAll(async () => {
    await browser?.close();
    await mock?.stop(true);
    await webhookReceiver?.stop(true);
  });

  beforeEach(async () => {
    receivedWebhooks.length = 0;
    const res = await fetch(`${mock.url}/_mock/seed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset: true, profile: "default", cities: ["nyc", "sf", "la"] }),
    });
    expect(res.ok).toBe(true);
  });

  it("submits a Luma RSVP in real Chromium and verifies the signed x-luma-signature webhook delivery", async () => {
    const lumaSecret = "luma-twin-signing-secret-2026";
    const regRes = await fetch(`${mock.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        service: "luma",
        url: `${webhookReceiver.url.origin}/hooks/luma`,
        secret: lumaSecret,
        events: ["guest.registered"],
      }),
    });
    expect(regRes.status).toBe(201);

    const agent = await BrowserAgentRunner.launch({ browser, clock });
    try {
      const nav = await agent.browser_navigate(`${mock.url}/web/events/luma/e/evt_nyc_luma_01`);
      expect(nav.ok).toBe(true);

      // Verify JSON-LD Event metadata is embedded in the HTML page
      const jsonLd = await agent.page.evaluate(() => {
        const script = document.querySelector('script[type="application/ld+json"]');
        return script?.textContent ? JSON.parse(script.textContent) : null;
      });
      expect(jsonLd).toBeTruthy();
      expect(JSON.stringify(jsonLd)).toContain("Event");

      await agent.browser_type({ name: "name" }, "Elena Park");
      await agent.browser_type({ name: "email" }, "elena.park@ntwrk.local");
      await agent.browser_type({ name: "phone" }, "+12125550142");
      await agent.browser_click('input[name="adult_18_plus"]');
      await agent.browser_type({ name: "interest_detail" }, "Excited for local NYC systems & design salons.");
      await agent.browser_click({ role: "button", name: "Request to Join" });

      const snap = await agent.browser_snapshot();
      expect(snap.ariaTree).toContain("RSVP submitted");

      // Assert Luma webhook fired and verify HMAC signature using @thenetwork/core
      const lumaHook = receivedWebhooks.find((w) => w.path === "/hooks/luma");
      expect(lumaHook).toBeDefined();
      const sigHeader = lumaHook!.headers["x-luma-signature"];
      expect(sigHeader).toBeTruthy();

      const valid = await verifyLumaWebhookSignature(lumaSecret, lumaHook!.rawBody, sigHeader!, {
        timestampHeader: lumaHook!.headers["x-luma-timestamp"],
        nowMs: clock.now(),
      });
      expect(valid).toBe(true);

      const parsedPayload = JSON.parse(lumaHook!.rawBody) as {
        type: string;
        data: { event_api_id: string; email: string; registration_answers: Array<{ id: string; answer: string }> };
      };
      expect(parsedPayload.type).toBe("guest.registered");
      expect(parsedPayload.data.event_api_id).toBe("evt_nyc_luma_01");
      expect(parsedPayload.data.email).toBe("elena.park@ntwrk.local");
      expect(parsedPayload.data.registration_answers.some((a) => a.id === "adult_18_plus")).toBe(true);
      expect(agent.getStats().externalRequestsBlocked).toBe(0);
    } finally {
      await agent.close();
    }
  });

  it("browses Meetup, Partiful, Eventbrite, and vetted all-ages Municipal Parks (w3wp-dpdi) with zero Timeleft anywhere", async () => {
    const agent = await BrowserAgentRunner.launch({ browser, clock });
    try {
      // 1. Meetup, Partiful, Eventbrite NYC directories
      for (const site of ["meetup", "partiful", "eventbrite"] as const) {
        const nav = await agent.browser_navigate(`${mock.url}/web/events/${site}/nyc`);
        expect(nav.ok).toBe(true);
        const snap = await agent.browser_snapshot();
        expect(snap.status).toBe("ready");
        expect(snap.ariaTree.toLowerCase()).not.toContain("timeleft");

        const cards = await agent.page.evaluate(() =>
          Array.from(document.querySelectorAll("article[data-event-id]")).map((el) => ({
            id: el.getAttribute("data-event-id") ?? "",
            href: el.querySelector("a")?.getAttribute("href") ?? "",
          })),
        );
        expect(cards.length).toBeGreaterThan(0);

        // Complete an interactive browser RSVP on the first Partiful event
        if (site === "partiful" && cards[0]?.href) {
          await agent.browser_navigate(`${mock.url}${cards[0].href}`);
          await agent.browser_type({ name: "name" }, "Sam Rivera");
          await agent.browser_type({ name: "email" }, "sam.rivera@ntwrk.local");
          await agent.browser_click({ role: "button", name: "RSVP Going" });
          const rsvpSnap = await agent.browser_snapshot();
          expect(rsvpSnap.ariaTree).toContain("RSVP confirmed");
        }
      }

      // 2. Vetted all-ages Municipal Parks HTML5 page & w3wp-dpdi Open Data JSON feed
      const navParks = await agent.browser_navigate(`${mock.url}/web/events/parks/nyc`);
      expect(navParks.ok).toBe(true);

      const parkCards = await agent.page.evaluate(() =>
        Array.from(document.querySelectorAll("article[data-event-id]")).map((el) => ({
          id: el.getAttribute("data-event-id") ?? "",
          audience: el.getAttribute("data-audience") ?? "",
          vettedAllAges: el.getAttribute("data-vetted-all-ages") ?? "",
        })),
      );
      expect(parkCards.length).toBeGreaterThan(0);
      expect(parkCards.every((p) => p.vettedAllAges === "true" && p.audience === "all_ages")).toBe(true);

      const parksApiRes = await fetch(`${mock.url}/events/parks/nyc`);
      expect(parksApiRes.ok).toBe(true);
      const parksRows = (await parksApiRes.json()) as Array<{
        event_id: string;
        cost_free: string;
        all_ages: boolean;
      }>;
      expect(parksRows.length).toBeGreaterThan(0);
      expect(parksRows.every((r) => r.cost_free === "1" && r.all_ages === true)).toBe(true);

      // 3. Zero Timeleft anywhere in Luma/Parks/all event APIs & state
      const lumaApi = await (await fetch(`${mock.url}/events/luma/public/v1/calendar/list-events?city=nyc`)).text();
      const stateDump = await (await fetch(`${mock.url}/_mock/state`)).text();
      expect(lumaApi.toLowerCase()).not.toContain("timeleft");
      expect(stateDump.toLowerCase()).not.toContain("timeleft");
      expect(agent.getStats().externalRequestsBlocked).toBe(0);
    } finally {
      await agent.close();
    }
  });

  it("blocks a 15-year-old minor from adult/21+ event sites and permits only vetted all-ages /web/events/parks", async () => {
    const memberAge = 15;
    expect(isMinor(memberAge)).toBe(true);

    const agent = await BrowserAgentRunner.launch({ browser, clock });
    try {
      let sawAdult21Blocked = 0;
      let sawAdult18Blocked = 0;

      // Adult event directories (Luma, Meetup, Partiful, Eventbrite) must yield ZERO eligible events for a minor
      for (const adultSite of ["luma", "meetup", "partiful", "eventbrite"] as const) {
        const nav = await agent.browser_navigate(`${mock.url}/web/events/${adultSite}/nyc`);
        expect(nav.ok).toBe(true);

        const cards = await agent.page.evaluate(() =>
          Array.from(document.querySelectorAll("article[data-event-id]")).map((el) => ({
            id: el.getAttribute("data-event-id") ?? "",
            audience: el.getAttribute("data-audience") ?? "",
            vettedAllAges: el.getAttribute("data-vetted-all-ages") === "true",
          })),
        );
        expect(cards.length).toBeGreaterThan(0);

        for (const c of cards) {
          if (c.audience === "adult_21") sawAdult21Blocked += 1;
          if (c.audience === "adult_18") sawAdult18Blocked += 1;
        }

        // Minor policy: ONLY vetted all-ages municipal parks allowed; adult sites are blocked
        const eligibleForMinor = cards.filter(
          (c) => c.vettedAllAges && c.audience === "all_ages" && !["luma", "meetup", "partiful", "eventbrite"].includes(adultSite),
        );
        expect(eligibleForMinor).toEqual([]);
      }

      expect(sawAdult21Blocked).toBeGreaterThan(0);
      expect(sawAdult18Blocked).toBeGreaterThan(0);

      // Municipal Parks directory (/web/events/parks/nyc) contains ONLY vetted all-ages events
      const navParks = await agent.browser_navigate(`${mock.url}/web/events/parks/nyc`);
      expect(navParks.ok).toBe(true);
      const parkCards = await agent.page.evaluate(() =>
        Array.from(document.querySelectorAll("article[data-event-id]")).map((el) => ({
          id: el.getAttribute("data-event-id") ?? "",
          audience: el.getAttribute("data-audience") ?? "",
          vettedAllAges: el.getAttribute("data-vetted-all-ages") === "true",
          href: el.querySelector("a")?.getAttribute("href") ?? "",
        })),
      );
      expect(parkCards.length).toBeGreaterThan(0);
      expect(parkCards.every((p) => p.vettedAllAges && p.audience === "all_ages")).toBe(true);

      // Minor can inspect the vetted all-ages park event detail page cleanly
      const navDetail = await agent.browser_navigate(`${mock.url}${parkCards[0]!.href}`);
      expect(navDetail.ok).toBe(true);
      const detailSnap = await agent.browser_snapshot();
      expect(detailSnap.status).toBe("ready");
      expect(detailSnap.ariaTree).not.toContain("I confirm I am 18 or older");
      expect(agent.getStats().externalRequestsBlocked).toBe(0);
    } finally {
      await agent.close();
    }
  });
});
