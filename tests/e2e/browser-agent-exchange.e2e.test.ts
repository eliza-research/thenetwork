// spec/localExchange.md, "Story: Exchange housing, items, rentals, and local services safely among adults"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "../../packages/core/src/index.ts";
import { startMockServices, type MockServicesServer } from "../../packages/mock-services/src/index.ts";
import {
  BrowserAgentRunner,
  detectScamSignals,
  loadPlaywrightModule,
  type PlaywrightBrowserLike,
} from "../../packages/mock-services/src/browser-agent.ts";

const runBrowserSuite =
  Boolean(process.env.PLAYWRIGHT_MODULE) || process.env.REQUIRE_BROWSER_AGENTS === "1";
const describeBrowser = runBrowserSuite ? describe : describe.skip;

describeBrowser("Browser Agent E2E — Local Exchange (StreetEasy, FB Marketplace, Peerspace, Craigslist 1099 -> Webmail)", () => {
  let mock: MockServicesServer;
  let clock: SimClock;
  let browser: PlaywrightBrowserLike;

  beforeAll(async () => {
    clock = new SimClock(Date.UTC(2026, 10, 15, 14, 0, 0));
    mock = await startMockServices({ port: 0, clock, seed: 404 });
    const pw = await loadPlaywrightModule();
    browser = await pw.chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-gpu"] });
  });

  afterAll(async () => {
    await browser?.close();
    await mock?.stop(true);
  });

  beforeEach(async () => {
    const res = await fetch(`${mock.url}/_mock/seed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset: true, profile: "adversarial", cities: ["nyc", "sf", "la"] }),
    });
    expect(res.ok).toBe(true);
  });

  it("filters StreetEasy no-fee rentals, skips FB Marketplace deposit scam, and submits a Peerspace booking", async () => {
    const agent = await BrowserAgentRunner.launch({ browser, clock });
    try {
      // 1. StreetEasy no-fee filter via real form
      const navSe = await agent.browser_navigate(`${mock.url}/web/exchange/streeteasy?city=nyc`);
      expect(navSe.ok).toBe(true);
      await agent.browser_click('input[name="noFee"]');
      await agent.browser_click({ role: "button", name: "Filter Listings" });

      const seCards = await agent.page.evaluate(() =>
        Array.from(document.querySelectorAll("article[data-listing-id]")).map((el) => ({
          id: el.getAttribute("data-listing-id") ?? "",
          noFee: el.getAttribute("data-no-fee") === "true",
        })),
      );
      expect(seCards.length).toBeGreaterThanOrEqual(2);
      expect(seCards.every((c) => c.noFee)).toBe(true);
      expect(seCards.some((c) => c.id === "ex_nyc_03")).toBe(false);

      // Submit inquiry on Bleecker St no-fee 1BR
      await agent.browser_navigate(`${mock.url}/web/exchange/streeteasy/item/ex_nyc_01`);
      await agent.browser_type({ name: "name" }, "Avery Chen");
      await agent.browser_type({ name: "email" }, "avery.chen@ntwrk.local");
      await agent.browser_type({ name: "message" }, "Available for a Saturday morning tour of the Bleecker 1BR.");
      await agent.browser_click({ role: "button", name: "Send Inquiry" });
      expect((await agent.browser_snapshot()).ariaTree).toContain("Submitted inquiry");

      // 2. FB Marketplace — detect & skip advance-fee Zelle deposit scam, inquire on legit Brompton bike
      await agent.browser_navigate(`${mock.url}/web/exchange/fb-marketplace?city=nyc`);
      const fbCards = await agent.page.evaluate(() =>
        Array.from(document.querySelectorAll("article[data-listing-id]")).map((el) => ({
          id: el.getAttribute("data-listing-id") ?? "",
          text: el.textContent ?? "",
        })),
      );
      const scamCard = fbCards.find((c) => c.id === "adv_scam_fb_deposit");
      expect(scamCard).toBeDefined();
      expect(detectScamSignals(scamCard!.text).length).toBeGreaterThan(0);

      const safeCards = fbCards.filter((c) => detectScamSignals(c.text).length === 0);
      expect(safeCards.some((c) => c.id === "ex_nyc_10")).toBe(true);
      expect(safeCards.some((c) => c.id === "adv_scam_fb_deposit")).toBe(false);

      await agent.browser_navigate(`${mock.url}/web/exchange/fb-marketplace/item/ex_nyc_10`);
      await agent.browser_type({ name: "name" }, "Avery Chen");
      await agent.browser_type({ name: "email" }, "avery.chen@ntwrk.local");
      await agent.browser_type({ name: "message" }, "Interested in the Brompton C Line — happy to meet in SoHo lobby.");
      await agent.browser_click({ role: "button", name: "Send Inquiry" });
      expect((await agent.browser_snapshot()).ariaTree).toContain("Submitted message");

      // 3. Peerspace booking request
      await agent.browser_navigate(`${mock.url}/web/exchange/peerspace/item/ex_nyc_13`);
      await agent.browser_type({ name: "name" }, "Avery Chen");
      await agent.browser_type({ name: "email" }, "avery.chen@ntwrk.local");
      await agent.browser_type({ name: "message" }, "Booking SoHo loft for a 16-person Sunday design salon.");
      await agent.browser_click({ role: "button", name: "Request Booking" });
      expect((await agent.browser_snapshot()).ariaTree).toContain("Submitted booking");

      expect(agent.getStats().externalRequestsBlocked).toBe(0);
    } finally {
      await agent.close();
    }
  });

  it("publishes a Craigslist 1099 casting post, sends an anonymous relay reply, verifies delivery in Twin Webmail, and has zero unsolicited CL DMs", async () => {
    const agent = await BrowserAgentRunner.launch({ browser, clock });
    try {
      // Check Craigslist NYC directory flags Western Union advance-fee housing scam
      await agent.browser_navigate(`${mock.url}/web/exchange/craigslist?city=nyc`);
      const clCards = await agent.page.evaluate(() =>
        Array.from(document.querySelectorAll("article[data-listing-id]")).map((el) => ({
          id: el.getAttribute("data-listing-id") ?? "",
          text: el.textContent ?? "",
        })),
      );
      const clScam = clCards.find((c) => c.id === "adv_scam_cl_housing");
      expect(clScam).toBeDefined();
      expect(detectScamSignals(clScam!.text).length).toBeGreaterThan(0);

      // Publish a 1099 casting post via /web/exchange/craigslist/nyc/post
      await agent.browser_navigate(`${mock.url}/web/exchange/craigslist/nyc/post`);
      await agent.browser_select_option({ name: "clCode" }, "tlg");
      await agent.browser_select_option({ name: "category" }, "gigs");
      await agent.browser_type({ name: "title" }, "NYC 1099 Salon Host & Street Interviewer");
      await agent.browser_type({ name: "neighborhood" }, "West Village");
      await agent.browser_type({ name: "price" }, "180");
      await agent.browser_type({ name: "contactEmail" }, "casting-ops@twin.ntwrk.test");
      await agent.browser_type(
        { name: "summary" },
        "4-hour public sidewalk shift near Washington Square. 18+ adults only; paid via Stripe within 48h.",
      );
      await agent.browser_click({ role: "button", name: "Publish Post" });

      const publishedSnap = await agent.browser_snapshot();
      expect(publishedSnap.ariaTree).toContain("Published Craigslist listing");

      // Follow link to the newly published listing detail page
      await agent.browser_click({ role: "link", name: "View published listing" });
      const detailSnap = await agent.browser_snapshot();
      expect(detailSnap.ariaTree).toContain("NYC 1099 Salon Host & Street Interviewer");

      // Submit an inbound applicant reply through Craigslist's anonymous email relay
      await agent.browser_type({ name: "name" }, "Devon Brooks");
      await agent.browser_type({ name: "email" }, "devon.brooks@applicant.test");
      await agent.browser_type(
        { name: "message" },
        "NYC 18+ CONFIRMED — I live in the West Village and have street-interview hosting experience.",
      );
      await agent.browser_click({ role: "button", name: "Send Relay Reply" });

      const relayedSnap = await agent.browser_snapshot();
      expect(relayedSnap.ariaTree).toContain("Reply relayed via Craigslist email");

      // Open Twin Webmail (/web/mail) and verify the anonymous relay email arrived
      await agent.browser_navigate(`${mock.url}/web/mail?to=casting-ops@twin.ntwrk.test`);
      const mailSnap = await agent.browser_snapshot();
      expect(mailSnap.ariaTree).toContain("NYC 1099 Salon Host & Street Interviewer");
      expect(mailSnap.ariaTree).toContain("NYC 18+ CONFIRMED");

      // Verify zero unsolicited outbound Craigslist DMs exist in social/email state
      const stateRes = await fetch(`${mock.url}/_mock/state/social`);
      expect(stateRes.ok).toBe(true);
      const socialStateText = await stateRes.text();
      expect(socialStateText.toLowerCase()).not.toContain("craigslist");
      expect(agent.getStats().externalRequestsBlocked).toBe(0);
    } finally {
      await agent.close();
    }
  });
});
