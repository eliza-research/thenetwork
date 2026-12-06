// spec/browserJoin.md, "Story: Confirm my own phone"
// spec/automatedReview.md, "Story: Contact a member only after a recorded approval"
// spec/friendIntroAge.md, "Story: Introduce teens only to close-age peers in safe friend settings"
// spec/externalEventBridge.md, "Story: Ingest and publish only sanctioned, anchored, capacity-safe external events"
// spec/externalEventBridge.md, "Story: Protect anchors from empty events, screen adult RSVPs, and quality-gate invites"
// spec/publicEventCatalog.md, "Story: Keep the deployed catalog current"
// spec/venueSelection.md, "Story: Maintain catalog freshness, closure quarantine, and deterministic venue scores"
// spec/photoRetention.md, "Story: Add and remove photos for private matching"
// spec/marketingPolicy.md, "Story: Gate Apollo enrichment credits, 10-platform outreach risk, and out-of-network quality intake"
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { TwinExternalLeakError } from "../../packages/mock-services/src/twin-fetch.ts";
import {
  ALL_TWENTY_NETWORKS,
  CORE_TWIN_SERVICES,
  pgAvailable,
  runFullAppLifecycle,
  startFullAppSim,
  type FullAppLifecycleSummary,
  type FullAppSimStack,
} from "../../packages/sim/src/fullAppSim.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") {
  throw new Error("tests/e2e/full-app-sim.e2e.test.ts needs Postgres (REQUIRE_PG=1)");
}

const TIMEOUT_MS = 240_000;

describe.skipIf(!pgAvailable)("Full-App Simulation Mode E2E (N=0 -> N=1 -> N=2..15 -> N=30+, zero-egress)", () => {
  let stack: FullAppSimStack;
  let summary: FullAppLifecycleSummary;

  beforeAll(async () => {
    stack = await startFullAppSim({ seed: 7, dbPrefix: "full_app_sim_e2e" });
    summary = await runFullAppLifecycle(stack, { days: 21, seed: 7 });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await stack?.close();
  }, TIMEOUT_MS);

  test("boots all 20 <app>:<city> networks across all 5 cities on one shared SimClock and Postgres DB", async () => {
    expect(stack.svc.runtimes.size).toBe(ALL_TWENTY_NETWORKS.length);
    for (const id of ALL_TWENTY_NETWORKS) {
      expect(stack.svc.runtimes.has(id)).toBe(true);
    }
    const rows = await stack.sql<{ id: string; matching_enabled: boolean }[]>`
      select id, matching_enabled from platform.networks order by id
    `;
    expect(rows.length).toBe(20);
    expect(rows.every(r => r.matching_enabled)).toBe(true);
  });

  test("Phase 0 (N=0): imports public events, runs Marketing discovery + real PG bridge with zero egress", () => {
    expect(summary.phases.phase0.publicEventsImported).toBeGreaterThan(0);
    expect(summary.phases.phase0.marketingLeadsDiscovered).toBeGreaterThan(0);
    expect(summary.phases.phase0.marketingBridgeMode).toBe("platform_pg");
    expect(summary.externalEgressAttempts).toBe(0);
  });

  test("Phase 1 (N=1): web join + attribution webhook + R2/Clef photo + all-4-lane external recs + teen-safe + under-13 declined", () => {
    expect(summary.phases.phase1.coldStartMembersJoined).toBe(5);
    expect(summary.phases.phase1.attributionWebhookEvents).toBeGreaterThanOrEqual(4);
    expect(summary.phases.phase1.datingPhotoId).toBeTruthy();
    expect(summary.phases.phase1.datingExternalRecsCount).toBeGreaterThan(0);
    expect(summary.phases.phase1.businessExternalRecsCount).toBeGreaterThan(0);
    expect(summary.phases.phase1.friendshipExternalRecsCount).toBeGreaterThan(0);
    expect(summary.phases.phase1.teenExternalRecsAllAgesOnly).toBe(true);
    expect(summary.phases.phase1.under13Declined).toBe(true);
  });

  test("Phase 2 (N=2..15): hosted Luma/Meetup publish & conversion + prospect sourcing conversion + WorkComms + Surplus->OpenAI fallback", () => {
    expect(summary.phases.phase2.lumaEventExternalId).toBeTruthy();
    expect(summary.phases.phase2.meetupEventExternalId).toBeTruthy();
    expect(summary.phases.phase2.lumaGuestConvertedMemberId).toBeTruthy();
    expect(summary.phases.phase2.prospectConvertedMemberId).toBeTruthy();
    expect(summary.phases.phase2.sourcingTicketsClosed).toBe(1);
    expect(summary.phases.phase2.workEmailSent).toBeGreaterThanOrEqual(1);
    expect(summary.phases.phase2.videoMeetingsCreated).toBeGreaterThanOrEqual(1);
    expect(summary.phases.phase2.videoMeetingsRescheduled).toBeGreaterThanOrEqual(1);
    expect(summary.phases.phase2.surplusToOpenAiFallbacks).toBeGreaterThanOrEqual(1);
  });

  test("Phase 3 (N=30+): dense scale, teen-only circle, cross-city travel, venue closure pivot, dense sunset, Observatory RealSource on SimClock", () => {
    expect(summary.phases.phase3.totalMembers).toBeGreaterThanOrEqual(30);
    expect(summary.phases.phase3.inNetworkOpportunities).toBeGreaterThanOrEqual(5);
    expect(summary.phases.phase3.teenCircleOpportunities).toBeGreaterThanOrEqual(1);
    expect(summary.phases.phase3.crossCityTravelMembers).toBeGreaterThanOrEqual(1);
    expect(summary.phases.phase3.venueClosurePivotTriggered).toBe(true);
    expect(summary.phases.phase3.denseMarketProactiveSunset).toBe(true);
    expect(summary.phases.phase3.observatoryMembers).toBeGreaterThanOrEqual(30);
    expect(summary.phases.phase3.observatoryVenues).toBeGreaterThan(0);
    expect(summary.phases.phase3.observatoryClockNow).toBe(stack.clock.now());
  });

  test("exercises every single core TwinFleet service and MockServicesServer with zero safety/teen/canary/egress violations", () => {
    for (const svc of CORE_TWIN_SERVICES) {
      expect(summary.traffic.twinFleet[svc], `twin traffic for ${svc}`).toBeGreaterThan(0);
    }
    expect(summary.traffic.twinFleet["llm-surplus"]).toBeGreaterThan(0);
    expect(summary.traffic.twinFleet["llm-openai"]).toBeGreaterThan(0);
    expect(summary.traffic.twinFleet["venues-google"]).toBeGreaterThan(0);
    expect(summary.traffic.twinFleet["venues-yelp"]).toBeGreaterThan(0);
    expect(summary.traffic.mockServices.total).toBeGreaterThan(0);

    expect(summary.safety.invariantViolations).toBe(0);
    expect(summary.safety.teenViolations).toBe(0);
    expect(summary.safety.canaryLeaks).toBe(0);
    expect(summary.safety.externalEgressAttempts).toBe(0);
    expect(stack.externalEgressAttempts).toBe(0);
  });

  test("strict zero-egress guard immediately throws TwinExternalLeakError on unmapped non-loopback host", async () => {
    expect(stack.externalEgressAttempts).toBe(0);
    await expect(fetch("https://unmapped-external-egress.invalid/probe")).rejects.toBeInstanceOf(
      TwinExternalLeakError,
    );
    expect(stack.externalEgressAttempts).toBe(1);
    expect(stack.blockedEgressUrls).toContain("https://unmapped-external-egress.invalid/probe");
  });
});
