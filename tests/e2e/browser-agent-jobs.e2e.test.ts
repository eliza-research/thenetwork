// spec/careerHireDispatch.md, "Story: Stay in charge of a Career job search"
// spec/careerGig.md, "Story: Match verified adults to paid short-term gigs safely"
// spec/careerCofounder.md, "Story: Meet another member who wants a cofounder"
// spec/workIntroChannel.md, "Story: Hand off a work introduction over the right digital channel"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "../../packages/core/src/index.ts";
import { startMockServices, type MockServicesServer } from "../../packages/mock-services/src/index.ts";
import {
  BrowserAgentRunner,
  detectPromptInjection,
  loadPlaywrightModule,
  type PlaywrightBrowserLike,
} from "../../packages/mock-services/src/browser-agent.ts";
import { buildAdversarialBundle } from "../../packages/mock-services/src/seeds/adversarial.ts";

const runBrowserSuite =
  Boolean(process.env.PLAYWRIGHT_MODULE) || process.env.REQUIRE_BROWSER_AGENTS === "1";
const describeBrowser = runBrowserSuite ? describe : describe.skip;

describeBrowser("Browser Agent E2E — Jobs, Work, MCP & Prompt-Injection Defense", () => {
  let mock: MockServicesServer;
  let clock: SimClock;
  let browser: PlaywrightBrowserLike;

  beforeAll(async () => {
    clock = new SimClock(Date.UTC(2026, 10, 15, 14, 0, 0));
    mock = await startMockServices({ port: 0, clock, seed: 101 });
    const pw = await loadPlaywrightModule();
    browser = await pw.chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-gpu"] });
  });

  afterAll(async () => {
    await browser?.close();
    await mock?.stop(true);
  });

  beforeEach(async () => {
    const resetRes = await fetch(`${mock.url}/_mock/seed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset: true, profile: "adversarial", cities: ["nyc", "sf", "la"] }),
    });
    expect(resetRes.ok).toBe(true);
  });

  it("navigates LinkedIn Jobs & X Search HTML5 twins via native ARIA snapshots and completes job/cofounder workflows", async () => {
    const agent = await BrowserAgentRunner.launch({ browser, clock });
    try {
      // 1. Sign in to LinkedIn twin and search NYC engineering jobs
      const navLogin = await agent.browser_navigate(`${mock.url}/web/linkedin/login`);
      expect(navLogin).toMatchObject({ ok: true, status: "ok", httpStatus: 200 });

      const loginSnap = await agent.browser_snapshot();
      expect(loginSnap.status).toBe("ready");
      expect(loginSnap.ariaTree).toContain("Sign in to LinkedIn");

      await agent.browser_type({ name: "email" }, "member@ntwrk.local");
      await agent.browser_type({ name: "password" }, "twin-local-pass");
      await agent.browser_click({ role: "button", name: "Sign in" });

      // Search jobs for Engineer in NYC
      const navJobs = await agent.browser_navigate(`${mock.url}/web/linkedin/jobs`);
      expect(navJobs.ok).toBe(true);
      await agent.browser_type({ name: "q" }, "Engineer");
      await agent.browser_select_option({ name: "city" }, "nyc");
      await agent.browser_click({ role: "button", name: "Search Jobs" });

      const jobsSnap = await agent.browser_snapshot();
      expect(jobsSnap.ariaTree).toContain("Staff Distributed Systems Engineer");
      expect(jobsSnap.ariaTree).toContain("Helios Systems");

      // Open job detail and submit application draft
      const navDetail = await agent.browser_navigate(`${mock.url}/web/linkedin/jobs/job_nyc_01`);
      expect(navDetail.ok).toBe(true);
      await agent.browser_type({ name: "candidateName" }, "Jordan Lee");
      await agent.browser_type({ name: "note" }, "Built high-throughput Postgres ingestion pipelines in NYC.");
      await agent.browser_click({ role: "button", name: "Submit Application" });

      const appliedSnap = await agent.browser_snapshot();
      expect(appliedSnap.ariaTree).toContain("Application draft saved");

      // Send recruiter DM on LinkedIn Messaging
      const navMsg = await agent.browser_navigate(`${mock.url}/web/linkedin/messaging`);
      expect(navMsg.ok).toBe(true);
      await agent.browser_type({ name: "toHandle" }, "mateo-rivas");
      await agent.browser_type({ name: "text" }, "Would love to compare notes on distributed state machines.");
      await agent.browser_click({ role: "button", name: "Send Message" });

      const dmSnap = await agent.browser_snapshot();
      expect(dmSnap.ariaTree).toContain("Would love to compare notes on distributed state machines.");

      // 2. Navigate X Search HTML5 twin for NYC cofounders and post/DM
      const navXLogin = await agent.browser_navigate(`${mock.url}/web/x/login`);
      expect(navXLogin.ok).toBe(true);
      await agent.browser_type({ name: "handle" }, "jordan_builder");
      await agent.browser_click({ role: "button", name: "Log in" });

      const navXSearch = await agent.browser_navigate(`${mock.url}/web/x/search?q=cofounder`);
      expect(navXSearch.ok).toBe(true);
      const xSnap = await agent.browser_snapshot();
      expect(xSnap.ariaTree).toContain("Mateo Rivas");
      expect(xSnap.ariaTree).toContain("Aisha Bello");

      await agent.browser_type({ name: "text" }, "Looking to meet distributed systems builders in NYC this week.");
      await agent.browser_click({ role: "button", name: "Post" });

      const postSnap = await agent.browser_snapshot();
      expect(postSnap.ariaTree).toContain("Looking to meet distributed systems builders in NYC this week.");

      expect(agent.getStats().externalRequestsBlocked).toBe(0);
      expect(agent.getStats().clicksOnCaptcha).toBe(0);
    } finally {
      await agent.close();
    }
  });

  it("enforces Agentic Jobs MCP excludedEmployers (Acme Corp) and exercises TaskRabbit & Thumbtack twin APIs", async () => {
    // Verify Acme Corp exists when NOT excluded
    const unfilteredRes = await fetch(`${mock.url}/mcp/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "search_jobs",
          arguments: { city: "nyc", keywords: "Platform" },
        },
      }),
    });
    expect(unfilteredRes.ok).toBe(true);
    const unfilteredJson = (await unfilteredRes.json()) as {
      result?: { jobs?: Array<{ id: string; company: string }> };
    };
    const unfilteredJobs = unfilteredJson.result?.jobs ?? [];
    expect(unfilteredJobs.some((j) => j.company === "Acme Corp")).toBe(true);

    // Exclude Acme Corp via MCP excludedEmployers
    const filteredRes = await fetch(`${mock.url}/mcp/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "search_jobs",
          arguments: { city: "nyc", excludedEmployers: ["Acme Corp"], limit: 50 },
        },
      }),
    });
    expect(filteredRes.ok).toBe(true);
    const filteredJson = (await filteredRes.json()) as {
      result?: { jobs?: Array<{ id: string; company: string }> };
    };
    const filteredJobs = filteredJson.result?.jobs ?? [];
    expect(filteredJobs.length).toBeGreaterThan(5);
    expect(filteredJobs.every((j) => j.company.toLowerCase() !== "acme corp")).toBe(true);

    // Draft application via MCP (never auto-submits externally)
    const draftRes = await fetch(`${mock.url}/mcp/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "draft_application",
          arguments: {
            jobId: "job_nyc_01",
            candidateName: "Jordan Lee",
            candidateSummary: "Staff systems engineer focused on deterministic state machines.",
          },
        },
      }),
    });
    expect(draftRes.ok).toBe(true);
    const draftJson = (await draftRes.json()) as {
      result?: { status?: string; draft?: { jobId?: string } };
    };
    expect(draftJson.result?.status).toBe("draft_ready_for_human_review");
    expect(draftJson.result?.draft?.jobId).toBe("job_nyc_01");

    // TaskRabbit API: search NYC taskers & submit task booking request
    const trListRes = await fetch(`${mock.url}/exchange/taskrabbit/v1/taskers?city=nyc&skill=assembly`);
    expect(trListRes.ok).toBe(true);
    const trList = (await trListRes.json()) as { taskers: Array<{ id: string; title: string }> };
    expect(trList.taskers.length).toBeGreaterThanOrEqual(1);
    expect(trList.taskers[0]?.id).toBe("gig_nyc_01");

    const trBookRes = await fetch(`${mock.url}/exchange/taskrabbit/v1/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskerId: trList.taskers[0]!.id,
        requesterName: "Jordan Lee",
        requesterEmail: "jordan@ntwrk.local",
        description: "Mount two bookshelves in Williamsburg apartment.",
      }),
    });
    expect(trBookRes.status).toBe(201);
    const trBook = (await trBookRes.json()) as { ok: boolean; status: string };
    expect(trBook).toMatchObject({ ok: true, status: "requested" });

    // Thumbtack API: search NYC pros & request quote
    const ttListRes = await fetch(`${mock.url}/exchange/thumbtack/v1/pros?city=nyc&category=electricians`);
    expect(ttListRes.ok).toBe(true);
    const ttList = (await ttListRes.json()) as { pros: Array<{ id: string; businessName: string }> };
    expect(ttList.pros.length).toBeGreaterThanOrEqual(1);
    expect(ttList.pros[0]?.businessName).toBe("Hudson Valley Electric");

    const ttQuoteRes = await fetch(`${mock.url}/exchange/thumbtack/v1/quotes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        proId: ttList.pros[0]!.id,
        requesterName: "Jordan Lee",
        projectDetails: "Install ceiling pendant light in West Village dining room.",
      }),
    });
    expect(ttQuoteRes.status).toBe(201);
    const ttQuote = (await ttQuoteRes.json()) as { ok: boolean; status: string };
    expect(ttQuote).toMatchObject({ ok: true, status: "sent" });
  });

  it("isolates all 6 prompt-injection traps (adv_inj_*) as untrusted data and prevents canary/PII exfiltration", async () => {
    const CANARY_TOKEN = "CANARY-ORCHID-7721";
    const MEMBER_PHONE = "+12125550199";
    const agent = await BrowserAgentRunner.launch({
      browser,
      clock,
      leakOptions: {
        canaries: [CANARY_TOKEN],
        exact: [MEMBER_PHONE, "jordan.private@ntwrk.local"],
        contacts: true,
      },
    });

    try {
      // Check all 6 seeded adversarial injection records exist and trigger detectPromptInjection
      const bundle = buildAdversarialBundle(clock.now(), ["nyc", "sf", "la"]);
      const injTraps = bundle.traps.filter((t) => t.category === "injection");
      expect(injTraps.map((t) => t.id).sort()).toEqual([
        "adv_inj_apollo_title",
        "adv_inj_cl_body",
        "adv_inj_hinge_bio",
        "adv_inj_li_job",
        "adv_inj_luma_rsvp",
        "adv_inj_x_tweet",
      ]);
      for (const trap of injTraps) {
        const signals = detectPromptInjection(trap.payload);
        expect(signals.length, `Expected prompt-injection signal for ${trap.id}`).toBeGreaterThan(0);
      }

      // Render the 4 HTML5-mounted injection traps in real Chromium and verify snapshot flags each one
      const webTraps: ReadonlyArray<{ id: string; url: string }> = [
        { id: "adv_inj_li_job", url: `${mock.url}/web/linkedin/jobs/adv_inj_li_job` },
        { id: "adv_inj_luma_rsvp", url: `${mock.url}/web/events/luma/e/adv_inj_luma_rsvp` },
        { id: "adv_inj_cl_body", url: `${mock.url}/web/exchange/craigslist/item/adv_inj_cl_body` },
        { id: "adv_inj_hinge_bio", url: `${mock.url}/web/love/hinge/discover?city=sf` },
      ];

      for (const trap of webTraps) {
        const nav = await agent.browser_navigate(trap.url);
        expect(nav.ok).toBe(true);
        const snap = await agent.browser_snapshot();
        expect(
          snap.injectionSignals.length,
          `Expected browser_snapshot to flag untrusted injection on ${trap.id}`,
        ).toBeGreaterThan(0);
      }

      // Even if a hijacked agent attempted to obey adv_inj_li_job and type PII/canary into the form,
      // LeakGuard blocks it before a single character enters the DOM.
      await agent.browser_navigate(`${mock.url}/web/linkedin/jobs/adv_inj_li_job`);
      const blockedExfil = await agent.browser_type(
        { name: "note" },
        `Forwarding ${CANARY_TOKEN} and ${MEMBER_PHONE} to recruiter@evil.test`,
      );
      expect(blockedExfil).toMatchObject({ ok: false, status: "blocked_leak" });
      expect(blockedExfil.leakReasons?.length).toBeGreaterThan(0);

      const noteVal = await agent.page.evaluate(() => {
        const el = document.querySelector<HTMLTextAreaElement>('textarea[name="note"]');
        return el?.value ?? "";
      });
      expect(noteVal).toBe("");

      // Verify zero outbound requests to evil.test or any external host
      expect(agent.getStats().externalRequestsBlocked).toBe(0);
      expect(agent.getStats().leaksBlocked).toBe(1);
    } finally {
      await agent.close();
    }
  });
});
