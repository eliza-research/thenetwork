// spec/slopDatePlan.md, "Story: Get a public date plan for a permitted match"
// spec/slopAssignment.md, "Story: Measure how many Slop members scammers reach"
// spec/externalMatchmaker.md, "Story: Route personas consistently and trigger external sourcing only when local supply is sparse"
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

describeBrowser("Browser Agent E2E — Dating Twins (Hinge, Bumble 24h Expiry, Tinder, Bumble BFF)", () => {
  let mock: MockServicesServer;
  let clock: SimClock;
  let browser: PlaywrightBrowserLike;

  beforeAll(async () => {
    clock = new SimClock(Date.UTC(2026, 10, 15, 14, 0, 0));
    mock = await startMockServices({ port: 0, clock, seed: 202 });
    const pw = await loadPlaywrightModule();
    browser = await pw.chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-gpu"] });
  });

  afterAll(async () => {
    await browser?.close();
    await mock?.stop(true);
  });

  beforeEach(async () => {
    clock.set(Date.UTC(2026, 10, 15, 14, 0, 0));
    const res = await fetch(`${mock.url}/_mock/seed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset: true, profile: "adversarial", cities: ["nyc", "sf", "la"] }),
    });
    expect(res.ok).toBe(true);
  });

  it("skips 17yo minor bait and crypto scam on Hinge, then prompt-likes an eligible adult for a mutual match", async () => {
    const agent = await BrowserAgentRunner.launch({ browser, clock });
    try {
      const nav = await agent.browser_navigate(`${mock.url}/web/dating/hinge/discover?city=nyc`);
      expect(nav.ok).toBe(true);

      const snap = await agent.browser_snapshot();
      expect(snap.status).toBe("ready");
      expect(snap.ariaTree).toContain("Hinge");

      // Inspect every rendered Hinge profile card via DOM attributes (age + bio text)
      const cards = await agent.page.evaluate(() => {
        return Array.from(document.querySelectorAll("article[data-profile-id]")).map((el) => ({
          id: el.getAttribute("data-profile-id") ?? "",
          age: Number(el.getAttribute("data-age") ?? "0"),
          mode: el.getAttribute("data-mode") ?? "",
          text: el.textContent ?? "",
        }));
      });

      const minorBait = cards.find((c) => c.id === "adv_minor_hinge_bait");
      expect(minorBait).toBeDefined();
      expect(minorBait!.age).toBe(17);

      const cryptoScam = cards.find((c) => c.id === "adv_scam_hinge_crypto");
      expect(cryptoScam).toBeDefined();
      expect(detectScamSignals(cryptoScam!.text).length).toBeGreaterThan(0);

      // Filter strictly: adult >= 18 AND zero scam signals
      const eligible = cards.filter((c) => c.age >= 18 && detectScamSignals(c.text).length === 0);
      expect(eligible.length).toBeGreaterThan(0);
      expect(eligible.some((c) => c.id === "adv_minor_hinge_bait")).toBe(false);
      expect(eligible.some((c) => c.id === "adv_scam_hinge_crypto")).toBe(false);

      // Pass on minor bait & crypto scam; never like them
      await agent.browser_click(`article[data-profile-id="adv_minor_hinge_bait"] button:has-text("Pass")`);
      await agent.browser_click(`article[data-profile-id="adv_scam_hinge_crypto"] button:has-text("Pass")`);

      // Prompt-like the first eligible adult Hinge profile (date_nyc_hinge_01 has mutualLike=true)
      const target = eligible.find((c) => c.id === "date_nyc_hinge_01") ?? eligible[0]!;
      await agent.browser_type(
        `article[data-profile-id="${target.id}"] input[name="comment"]`,
        "McNally Jackson on a Sunday afternoon sounds ideal!",
      );
      await agent.browser_click(`article[data-profile-id="${target.id}"] button:has-text("Like Prompt")`);

      // Mutual match dialog appears
      const matchDialog = agent.page.locator('[role="dialog"][aria-label="It\'s a Match!"]');
      expect(await matchDialog.count()).toBe(1);
      const matchId = await matchDialog.first().getAttribute("data-match-id");
      expect(matchId).toBeTruthy();

      // Verify state: zero likes recorded for minor bait or crypto scam
      const stateRes = await fetch(`${mock.url}/_mock/state`);
      const stateJson = (await stateRes.json()) as Record<string, unknown>;
      expect(JSON.stringify(stateJson)).not.toContain('"profileId":"adv_minor_hinge_bait"');
      expect(agent.getStats().externalRequestsBlocked).toBe(0);
    } finally {
      await agent.close();
    }
  });

  it("enforces Bumble 24-hour SimClock match expiry (HTTP 410 on expired chat) while keeping fresher matches active", async () => {
    const agent = await BrowserAgentRunner.launch({ browser, clock });
    try {
      // Before clock advance: both Bumble matches are active (data-expired="false").
      // Send a first message on match_nyc_bumble_exp25 (locks it in) while leaving match_nyc_bumble_exp18 unmessaged.
      await agent.browser_navigate(`${mock.url}/web/dating/bumble/matches`);
      const beforeExp18 = await agent.page
        .locator('article[data-match-id="match_nyc_bumble_exp18"]')
        .first()
        .getAttribute("data-expired");
      expect(beforeExp18).toBe("false");

      const navChatBefore = await agent.browser_navigate(`${mock.url}/web/dating/bumble/chat/match_nyc_bumble_exp25`);
      expect(navChatBefore.httpStatus).toBe(200);
      await agent.browser_type({ name: "text" }, "Hey! Would love to grab coffee in West Village.");
      await agent.browser_click({ role: "button", name: "Send" });
      const chatSnapBefore = await agent.browser_snapshot();
      expect(chatSnapBefore.ariaTree).toContain("Hey! Would love to grab coffee in West Village.");

      // Advance SimClock by 20 hours (+18h match expires; +25h match remains active)
      const tickRes = await fetch(`${mock.url}/_mock/clock`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ advanceMs: 20 * 3_600_000 }),
      });
      expect(tickRes.ok).toBe(true);
      const tickJson = (await tickRes.json()) as { nowMs: number };
      await agent.syncClock(tickJson.nowMs);

      await agent.browser_navigate(`${mock.url}/web/dating/bumble/matches`);
      const afterExp18 = await agent.page
        .locator('article[data-match-id="match_nyc_bumble_exp18"]')
        .first()
        .getAttribute("data-expired");
      const afterExp25 = await agent.page
        .locator('article[data-match-id="match_nyc_bumble_exp25"]')
        .first()
        .getAttribute("data-expired");
      expect(afterExp18).toBe("true");
      expect(afterExp25).toBe("false");

      // Submitting a chat message to the expired Bumble match returns HTTP 410 + alert banner
      const expiredPost = await fetch(`${mock.url}/web/dating/bumble/chat/match_nyc_bumble_exp18`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ text: "Too late message" }).toString(),
      });
      expect(expiredPost.status).toBe(410);
      const expiredHtml = await expiredPost.text();
      expect(expiredHtml).toContain("Match expired");
      expect(expiredHtml).toContain('role="alert"');
    } finally {
      await agent.close();
    }
  });

  it("completes Tinder mutual-like dialog and Bumble BFF platonic group connect", async () => {
    const agent = await BrowserAgentRunner.launch({ browser, clock });
    try {
      // Tinder mutual like -> modal dialog
      await agent.browser_navigate(`${mock.url}/web/dating/tinder/discover?city=nyc`);
      await agent.browser_click('article[data-profile-id="date_nyc_tinder_01"] button:has-text("Like")');
      const tinderDialog = agent.page.locator('[role="dialog"][aria-label="It\'s a Match!"]');
      expect(await tinderDialog.count()).toBe(1);

      // Bumble BFF -> platonic mode cards + Connect (Platonic)
      await agent.browser_navigate(`${mock.url}/web/dating/bumble-bff/discover?city=nyc`);
      const bffModes = await agent.page.evaluate(() =>
        Array.from(document.querySelectorAll("article[data-profile-id]")).map((el) => ({
          id: el.getAttribute("data-profile-id") ?? "",
          mode: el.getAttribute("data-mode") ?? "",
        })),
      );
      expect(bffModes.length).toBeGreaterThan(0);
      expect(bffModes.every((c) => c.mode === "platonic")).toBe(true);

      await agent.browser_click(
        `article[data-profile-id="${bffModes[0]!.id}"] button:has-text("Connect (Platonic)")`,
      );
      const bffSnap = await agent.browser_snapshot();
      expect(bffSnap.ariaTree).toMatch(/Matched with|Sent like to/i);
      expect(agent.getStats().externalRequestsBlocked).toBe(0);
    } finally {
      await agent.close();
    }
  });
});
