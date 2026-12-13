import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { type LLM } from "../../../packages/core/src/llm.ts";
import { AgentLifecycleManager } from "../src/agent-lifecycle.ts";
import {
  applyAttributionToBandit,
  CANONICAL_GAME_BANDIT_ARMS,
  CANONICAL_TRACK_TO_DESIRE_LANE,
  resolveBanditArmForChannel,
  VALID_BANDIT_TRACKS,
} from "../src/bandit.ts";
import {
  buildBringAFriendQrBatchPlan,
  dispatchDueBdAudits,
  dispatchDueMysteryAudit,
  prepareBdKitShipment,
} from "../src/bd-engine.ts";
import {
  buildCityLaunchSeed,
  seedCityLaunch,
} from "../src/city-launch-engine.ts";
import {
  buildCityAmbassadorOnboardingPacket,
  buildNetworkExchangeOpsTask,
  buildPeonInternalOpsPosting,
  buildWorkerToMemberIntakeCandidate,
  CrowdsourcingEngine,
  parseShiftEstimatedHours,
} from "../src/crowdsourcing.ts";
import { MarketingAutopilotDaemon } from "../src/daemon.ts";
import {
  canShareDesireData,
  classifyDesireAndSide,
  getDesireLane,
  inferDesireLanesFromText,
  matchesDesireKeyword,
} from "../src/desire-lanes.ts";
import {
  buildDiscoveryQueriesFromDeficits,
  buildWeeklyCityDropDigest,
  discoverCityLeads,
  extractIntentSignal,
  parseHnHiringComments,
  parseMeetupGraphqlEvents,
  parseRedditFeed,
  persistDiscoveredVips,
} from "../src/discovery.ts";
import {
  createIntakeBridge,
  promoteAndDeliverCandidate,
  scoreLumaRsvpCandidate,
} from "../src/intake-bridge.ts";
import type { SupplyDeficitSignal } from "../src/network-bridge.ts";
import {
  buildPlatformDraft,
  dispatchPlatformTouch,
  EXTENDED_OUTREACH_PLATFORMS,
  getPlatformPlaybook,
} from "../src/platform-playbooks.ts";
import { SocialAdapterRegistry } from "../src/adapters/social.ts";
import { MemoryMarketingStore } from "../src/store.ts";
import type { RiskDial } from "../src/types.ts";
import {
  applyVideoRetentionToBandit,
  evaluateStoredVideoRetention,
  storedVideoToScriptManifest,
} from "../src/video-factory.ts";
import {
  scoreVipProspect,
  VipDiscoveryEngine,
} from "../src/vip-engine.ts";

const START_MS = Date.parse("2026-12-05T15:00:00.000Z");

describe("Wave 2 Track 1 — GTM & Marketing Engine Growth Upgrades", () => {
  test("1. desire-lanes fixes yc/nyc & vc/service collisions, adds 6 core taxonomy lanes, and classifies supply/demand side", () => {
    expect(matchesDesireKeyword("running clubs in nyc this weekend", "yc")).toBe(false);
    expect(matchesDesireKeyword("customer service team in brooklyn", "vc")).toBe(false);
    expect(matchesDesireKeyword("yc w26 startup founder", "yc")).toBe(true);
    expect(matchesDesireKeyword("seed stage vc fund", "vc")).toBe(true);

    const nycFriends = inferDesireLanesFromText("just moved to nyc looking for a run club");
    expect(nycFriends.primaryDesireLane).toBe("sport_wellness_crew");
    expect(nycFriends.desireLanes).not.toContain("cofounder_venture");

    const sixNewLanes = [
      "peon_gigs",
      "local_items_exchange",
      "local_services",
      "local_rentals_share",
      "community_classes_events",
      "community_volunteers",
    ] as const;
    for (const laneId of sixNewLanes) {
      const spec = getDesireLane(laneId);
      expect(spec).toBeDefined();
      expect(spec?.minPaidMarketingAge).toBe(18);
    }
    expect(canShareDesireData("soulmate_dating", "peon_gigs")).toBe(false);
    expect(canShareDesireData("soulmate_dating", "local_services")).toBe(false);

    const supplyHiring = classifyDesireAndSide("We are hiring a founding engineer for our stealth startup");
    expect(supplyHiring.side).toBe("supply");
    expect(supplyHiring.primaryDesireLane).toBe("cofounder_venture");

    const demandNewInCity = classifyDesireAndSide("Just moved to NYC and looking for friends for weekend board game nights");
    expect(demandNewInCity.side).toBe("demand");
    expect(demandNewInCity.primaryDesireLane).toBe("ideal_friends");
  });

  test("2. discovery extracts intent signals, parses HN hiring comments, boosts Reddit intent, fixes Meetup vertical, wires deficits, dedupes VIPs, and builds k>=5 weekly drops", async () => {
    const clock = new SimClock(START_MS);
    const nowIso = new Date(clock.now()).toISOString();

    const sig = extractIntentSignal("Looking for a technical co-founder in Brooklyn for an AI agent startup", "reddit");
    expect(sig).toMatchObject({
      kind: "seeking_cofounder",
      desireLane: "cofounder_venture",
      suggestedOfferKind: "cofounder_intro",
    });

    const hnHiring = parseHnHiringComments(
      {
        hits: [
          {
            objectID: "42001",
            story_title: "Ask HN: Who is hiring? (December 2026)",
            author: "foundernyc",
            comment_text: "Acme Systems | Founding Engineer | NYC Onsite (SoHo) | Hiring distributed systems builders.",
          },
          {
            objectID: "42002",
            story_title: "Ask HN: Who wants to be hired?",
            author: "rustbuilder",
            comment_text: "Location: Brooklyn NYC | Remote/Hybrid | Staff Rust & Postgres engineer seeking work.",
          },
        ],
      },
      nowIso,
      "nyc",
    );
    expect(hnHiring).toHaveLength(2);
    expect(hnHiring[0]?.intentSignal?.kind).toBe("hiring_role");
    expect(hnHiring[1]?.intentSignal?.kind).toBe("seeking_role");
    expect(hnHiring[0]?.vertical).toBe("peon");

    const redditAll = parseRedditFeed(
      {
        data: {
          children: [
            {
              data: {
                id: "r1",
                subreddit: "AskNYC",
                title: "Just moved to NYC — looking for a West Village run club or dinner group",
                selftext: "28yo designer hoping to meet consistent local friends.",
                author: "newlocal28",
                score: 12,
                num_comments: 4,
              },
            },
            {
              data: {
                id: "r2",
                subreddit: "nyc",
                title: "Subway photo from the Manhattan Bridge",
                selftext: "Nice sunrise today.",
                author: "commuter",
                score: 12,
                num_comments: 4,
              },
            },
          ],
        },
      },
      nowIso,
      "nyc",
    );
    expect(redditAll[0]?.intentSignal?.kind).toBe("new_in_city");
    expect(redditAll[0]?.score ?? 0).toBeGreaterThan(redditAll[1]?.score ?? 0);
    const redditIntentOnly = parseRedditFeed(
      {
        data: {
          children: [
            { data: { id: "r1", subreddit: "AskNYC", title: "Just moved to NYC looking for friends", author: "a" } },
            { data: { id: "r2", subreddit: "nyc", title: "Sunrise over East River", author: "b" } },
          ],
        },
      },
      nowIso,
      "nyc",
      { intentOnly: true },
    );
    expect(redditIntentOnly).toHaveLength(1);

    const meetupWork = parseMeetupGraphqlEvents(
      {
        data: {
          eventSearch: {
            edges: [
              {
                node: {
                  id: "mu-1",
                  title: "NYC Founding Engineers & Startup Hiring Night",
                  eventUrl: "https://www.meetup.com/nyc-founders/events/1",
                  description: "Engineers and startup founders hiring for seed roles.",
                  rsvps: { totalCount: 30 },
                  group: { name: "NYC Founders", urlname: "nyc-founders" },
                },
              },
            ],
          },
        },
      },
      nowIso,
      "nyc",
    );
    expect(meetupWork[0]?.vertical).toBe("peon");

    const deficits: SupplyDeficitSignal[] = [
      {
        appId: "peon",
        city: "nyc",
        domain: "peon.biz",
        desireLane: "cofounder_venture",
        activeAdultBucket: 8,
        unmetAdultBucket: 18,
        deficitRatioBps: 22500,
        topTags: ["rust_systems", "ai_agents"],
        signalSource: "platform_pg",
        urgencyScore: 0.9,
      },
      {
        appId: "friends",
        city: "nyc",
        domain: "friends.help",
        desireLane: "ideal_friends",
        activeAdultBucket: 3,
        unmetAdultBucket: 4,
        deficitRatioBps: 13333,
        topTags: ["small_bucket_suppressed"],
        signalSource: "platform_pg",
        urgencyScore: 0.8,
      },
    ];
    const queries = buildDiscoveryQueriesFromDeficits("nyc", deficits);
    expect(queries.priorityLanes).toEqual(["cofounder_venture"]);
    expect(queries.hnQuery).toContain("rust systems");

    const digest = buildWeeklyCityDropDigest("nyc", deficits, hnHiring, { generatedAt: nowIso });
    expect(digest.kAnonymityFloor).toBe(5);
    expect(digest.items).toHaveLength(1);
    expect(digest.items[0]?.desireLane).toBe("cofounder_venture");
    expect(digest.digestText).not.toContain("small bucket suppressed");

    const store = new MemoryMarketingStore({ clock });
    const seeded = await seedCityLaunch(store, "nyc");
    const runResult = {
      city: "nyc",
      discoveredAt: nowIso,
      leads: hnHiring,
      errors: [],
      sourceCounts: { hn: 2 },
    };
    const firstPersist = await persistDiscoveredVips(store, seeded.campaign.id, runResult);
    expect(firstPersist.persisted).toHaveLength(2);
    const secondPersist = await persistDiscoveredVips(store, seeded.campaign.id, runResult);
    expect(secondPersist.persisted).toHaveLength(0);
    expect(secondPersist.skippedCount).toBe(2);

    const fetchedUrls: string[] = [];
    const discWithYt = await discoverCityLeads({
      city: "nyc",
      clock,
      includeSources: ["youtube_rss"],
      fetchImpl: (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        fetchedUrls.push(url);
        return Promise.resolve(
          new Response(
            `<?xml version="1.0"?><feed><title>NYC Vox</title><entry><yt:videoId>vid1</yt:videoId><title>Street interview in SoHo</title><link href="https://youtube.com/watch?v=vid1"/></entry></feed>`,
            { status: 200 },
          ),
        );
      },
    });
    expect(fetchedUrls.length).toBeGreaterThanOrEqual(1);
    expect(discWithYt.leads.length).toBeGreaterThanOrEqual(1);
  });

  test("3. platform-playbooks adds 5 platforms, injects offerContext, scopes health by channelAccountId, and fails closed without live transport", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    const seeded = await seedCityLaunch(store, "nyc");

    for (const p of ["instagram", "tiktok", "discord", "hn", "github"] as const) {
      expect(EXTENDED_OUTREACH_PLATFORMS).toContain(p);
      expect(getPlatformPlaybook(p).requiresLinkFreeFirstTouch).toBe(true);
      const draft = buildPlatformDraft({
        platform: p,
        city: "nyc",
        recipientName: "Jordan",
        specificContext: "distributed Postgres replication",
        peerSummary: "a staff database maintainer in Williamsburg",
        offerContext: {
          kind: "peer_intro",
          concreteOffer: "Happy to share a seat at Thursday's 6-person systems table",
        },
      });
      expect(draft.body).toContain("Thursday's 6-person systems table");
      expect(draft.risk.pass).toBe(true);
    }

    for (let i = 0; i < 2; i += 1) {
      await store.recordPlatformInteraction({
        campaignId: seeded.campaign.id,
        platform: "x",
        channelAccountId: "acct-bad",
        contactHash: `h-bad-${i}`,
        direction: "outbound",
        interactionKind: "public_reply",
        reportRiskScore: 10,
        outcome: "reported",
      });
    }
    const healthyAcct = await dispatchPlatformTouch({
      store,
      clock,
      campaignId: seeded.campaign.id,
      city: "nyc",
      platform: "x",
      channelAccountId: "acct-good",
      contactIdentifier: "@builder_good",
      identifierKind: "handle",
      interactionKind: "public_reply",
      bodyText: "Great point on Postgres indexing — know a staff engineer in SoHo exploring the same pattern if useful.",
      dryRun: true,
    });
    expect(healthyAcct.allowed).toBe(true);
    expect(healthyAcct.health.status).toBe("active");

    const blockedNoTransport = await dispatchPlatformTouch({
      store,
      clock,
      campaignId: seeded.campaign.id,
      city: "nyc",
      platform: "x",
      channelAccountId: "acct-good",
      contactIdentifier: "@builder_live_no_transport",
      identifierKind: "handle",
      interactionKind: "public_reply",
      bodyText: "Good point on Postgres indexing — know a staff engineer in SoHo working on the exact same pattern.",
      dryRun: false,
    });
    expect(blockedNoTransport.allowed).toBe(false);
    expect(blockedNoTransport.reason).toBe("no_transport_configured_for_platform");
    expect(blockedNoTransport.interaction?.outcome).toBe("blocked_policy");
  });

  test("4. vip-engine wires k>=5 supplyDeficits into scoreVipProspect and buildAndValidateVipInvite without fabricating peer claims", () => {
    const deficits: SupplyDeficitSignal[] = [
      {
        appId: "peon",
        city: "nyc",
        domain: "peon.biz",
        desireLane: "cofounder_venture",
        activeAdultBucket: 6,
        unmetAdultBucket: 20,
        deficitRatioBps: 33333,
        topTags: ["rust_infra", "agent_evals"],
        signalSource: "platform_pg",
        urgencyScore: 0.95,
      },
    ];
    const scored = scoreVipProspect({
      archetypeSlug: "startup_founder",
      city: "nyc",
      primarySourceAuthority: "tier1_filing",
      citationsOrStarsOrFundingScore: 80,
      proofOfWorkHook: "your SEC Form D filing for KernelOps in SoHo",
      supplyDeficits: deficits,
    });
    expect(scored.priorityScore).toBeDefined();
    expect(scored.breakdown.demandAdjustment).toBeDefined();

    const engine = new VipDiscoveryEngine({ clock: new SimClock(START_MS) });
    const invite = engine.buildAndValidateVipInvite({
      firstName: "Maya",
      archetypeSlug: "startup_founder",
      city: "nyc",
      neighborhood: "SoHo",
      proofOfWork1Line: "your essay on deterministic agent evaluation",
      senderName: "Alex",
      offerMode: "bilateral_intro",
      supplyDeficits: deficits,
    });
    expect(invite.valid).toBe(true);
    expect(invite.body).toContain("rust infra and agent evals");
    expect(invite.coSeatedRoles).toEqual([]);
  });

  test("5. bd-engine builds Bring-a-Friend QR plans and dispatches due Day-14 audits via daemon batch helper", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    const seeded = await seedCityLaunch(store, "nyc");

    const slopBaf = buildBringAFriendQrBatchPlan({
      city: "nyc",
      appId: "slop",
      campaignId: seeded.campaign.id,
      sequenceNumber: 1,
    });
    expect(slopBaf.loopKind).toBe("nominate_one_friend");
    expect(slopBaf.destinationUrl).toContain("slop.date");
    expect(slopBaf.destinationUrl).not.toContain("peon.biz");

    const friendsBaf = buildBringAFriendQrBatchPlan({
      city: "nyc",
      appId: "friends",
      campaignId: seeded.campaign.id,
      sequenceNumber: 2,
    });
    expect(friendsBaf.loopKind).toBe("three_plus_three_table");
    expect(friendsBaf.destinationUrl).toContain("friends.help");

    const deal = await store.createBdDeal({
      campaignId: seeded.campaign.id,
      city: "nyc",
      desireLane: "soulmate_dating",
      venueName: "Balthazar SoHo",
      vertical: "slop",
      stage: "contracted",
      offeredCents: 10_000,
    });
    const shipped = await prepareBdKitShipment({ deal, store, clock, dryRun: true });
    const calls: string[] = [];
    const adapter = {
      execute: (tool: "dub" | "rentahuman" | "email") => {
        calls.push(tool);
        return Promise.resolve({ ok: true, data: { id: "b-1" } });
      },
    };
    const early = await dispatchDueMysteryAudit({ deal: shipped.deal, store, paidAdapters: adapter, clock, dryRun: true });
    expect(early.dispatched).toBe(false);
    expect(early.reason).toBe("audit_not_due_yet");

    clock.advance(14 * 86_400_000 + 1_000);
    const dueBatch = await dispatchDueBdAudits({ store, paidAdapters: adapter, clock, campaignId: seeded.campaign.id, dryRun: true });
    expect(dueBatch.dispatchedDealIds).toEqual([deal.id]);
    expect(calls).toEqual(["rentahuman"]);

    const secondPass = await dispatchDueBdAudits({ store, paidAdapters: adapter, clock, campaignId: seeded.campaign.id, dryRun: true });
    expect(secondPass.dispatchedDealIds).toEqual([]);
  });

  test("5b. an unparseable audit due date is not treated as due now for the paid mystery audit", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    const seeded = await seedCityLaunch(store, "nyc");
    const deal = await store.createBdDeal({
      campaignId: seeded.campaign.id,
      city: "nyc",
      desireLane: "soulmate_dating",
      venueName: "Balthazar SoHo",
      vertical: "slop",
      stage: "kit_shipped",
      offeredCents: 10_000,
      notes: "kit shipped [audit_due:next-week]",
    });
    const calls: string[] = [];
    const adapter = {
      execute: (tool: "dub" | "rentahuman" | "email") => {
        calls.push(tool);
        return Promise.resolve({ ok: true, data: { id: "b-1" } });
      },
    };
    const res = await dispatchDueMysteryAudit({ deal, store, paidAdapters: adapter, clock, dryRun: true });
    expect(res.dispatched).toBe(false);
    expect(res.reason).toBe("audit_due_date_invalid");
    expect(calls).toEqual([]);

    const batch = await dispatchDueBdAudits({ store, paidAdapters: adapter, clock, campaignId: seeded.campaign.id, dryRun: true });
    expect(batch.dispatchedDealIds).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("5c. a dispatched Day-14 audit is not re-dispatched when the deal notes fill the 2000-char cap", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    const seeded = await seedCityLaunch(store, "nyc");
    const deal = await store.createBdDeal({
      campaignId: seeded.campaign.id,
      city: "nyc",
      desireLane: "soulmate_dating",
      venueName: "Long Notes Bar",
      vertical: "slop",
      stage: "contracted",
      offeredCents: 10_000,
      notes: "x".repeat(2000),
    });
    const shipped = await prepareBdKitShipment({ deal, store, clock, dryRun: true });
    const calls: string[] = [];
    const adapter = {
      execute: (tool: "dub" | "rentahuman" | "email") => {
        calls.push(tool);
        return Promise.resolve({ ok: true, data: { id: "b-1" } });
      },
    };
    clock.advance(14 * 86_400_000 + 1_000);
    const dueBatch = await dispatchDueBdAudits({ store, paidAdapters: adapter, clock, campaignId: seeded.campaign.id, dryRun: true });
    expect(dueBatch.dispatchedDealIds).toEqual([deal.id]);
    expect(calls).toEqual(["rentahuman"]);

    const secondPass = await dispatchDueBdAudits({ store, paidAdapters: adapter, clock, campaignId: seeded.campaign.id, dryRun: true });
    expect(secondPass.dispatchedDealIds).toEqual([]);
    expect(calls).toEqual(["rentahuman"]);
    const stored = await store.getBdDeal(deal.id);
    expect(stored?.notes?.length).toBeLessThanOrEqual(2000);
    expect(stored?.notes).toContain("[audit_dispatched:");
    expect(shipped.deal.id).toBe(deal.id);
  });

  test("5d. concurrent shipments reserve distinct codes before dispatch, even for the same venue", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    const seeded = await seedCityLaunch(store, "nyc");
    const secondCampaign = await store.createCampaign({
      slug: "nyc-second", name: "NYC second", city: "nyc", appId: "all",
      monthlyBudgetCents: 500_000, dailyCapCents: 50_000, maxTaskCents: 5_000, status: "active",
    });
    const deals = await Promise.all([seeded.campaign, secondCampaign].map(campaign => store.createBdDeal({
      campaignId: campaign.id, city: "nyc", desireLane: "soulmate_dating", venueName: "Balthazar SoHo",
      vertical: "slop", stage: "contracted", offeredCents: 10_000,
    })));
    const dispatched: string[] = [];
    const shipments = await Promise.all(deals.map(deal => prepareBdKitShipment({
      deal, store, clock, dryRun: true, sequenceNumber: 1,
      paidAdapters: {
        async execute(tool: string, data: Record<string, unknown>) {
          expect(tool).toBe("dub");
          const code = String(data.key);
          expect(await store.getQrBatchByCode(code)).toMatchObject({
            campaignId: deal.campaignId, assignedToType: "bd_deal", assignedToId: deal.id,
          });
          dispatched.push(code);
          return { ok: true, data: { id: "dub-" + code } };
        },
      },
    })));
    expect(dispatched.map(code => code.slice(-3)).sort()).toEqual(["001", "002"]);
    for (const { qrBatch, deal } of shipments) {
      const sequenceNumber = Number(qrBatch.batchCode.slice(-3));
      const retry = await prepareBdKitShipment({ deal, store, clock, dryRun: true, sequenceNumber });
      expect(retry.qrBatch).toMatchObject({ id: qrBatch.id, dubLinkId: "dub-" + qrBatch.batchCode, assignedToId: deal.id });
    }
  });

  test("5e. a non-incrementable QR sequence never reaches a stored code", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    const { campaign } = await seedCityLaunch(store, "nyc");
    const deal = await store.createBdDeal({ campaignId: campaign.id, venueName: "Café", vertical: "slop" });
    const result = await prepareBdKitShipment({ deal, store, clock, dryRun: true, sequenceNumber: Number.MAX_SAFE_INTEGER + 1 });
    expect(result.qrBatch.batchCode).toMatch(/-001$/);
  });

  test("6. crowdsourcing closes W-9 bypass, parses shift hours without parens, preserves dispatch errors, and adds Reverse-Classifieds, self-dogfooding & ambassador packets", async () => {
    expect(parseShiftEstimatedHours("1:00 PM - 5:00 PM")).toBe(4);
    expect(parseShiftEstimatedHours("13:00 - 16:30")).toBe(3.5);
    expect(parseShiftEstimatedHours("Sat 2:00 PM - 6:00 PM (4 hours)")).toBe(4);

    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    const seeded = await seedCityLaunch(store, "nyc");
    const worker = await store.upsertHuman({
      handleOrEmailHmac: "w9-worker-hmac",
      contactEmail: "worker@example.com",
      displayLabel: "Verified Adult Worker",
      channel: "email",
      role: "creator",
      city: "nyc",
      lowestAge: 26,
      stopped: false,
      banned: false,
    });
    const bigTask = await store.createTask({
      campaignId: seeded.campaign.id,
      tier: 4,
      taskKind: "creator_video",
      city: "nyc",
      desireLane: "soulmate_dating",
      title: "Anchor Creator Video",
      briefText: "3 interviews with #Ad disclosure",
      vendorChannel: "creator_direct",
      amountCents: 55_000,
      qrBatchCode: "CR-NYC-W9",
      payoutRail: "fiat_stripe",
      assigneeHumanId: worker.id,
      assigneeAgeYears: 26,
      status: "shift_active",
    });
    const cs = new CrowdsourcingEngine({ store, clock });
    const blockedNoW9 = await cs.submitAndEvaluateProof({
      taskId: bigTask.id,
      proofKind: "creator_video",
      evidenceUrl: "https://www.youtube.com/watch?v=abc123",
      checkinMediaHashes: ["hash-w9-1", "hash-w9-2"],
      qrScansCount: 15,
      verifiedSignupsCount: 5,
      ftcDisclosed: true,
      geoTimeValid: true,
      likenessReleaseOk: true,
      shiftDone: true,
      phoneLineType: "postpaid",
    });
    expect(blockedNoW9.approved).toBe(true);
    expect(blockedNoW9.payoutAuthorized).toBe(false);
    expect(blockedNoW9.payoutError).toContain("w9");

    const reverse = buildWorkerToMemberIntakeCandidate({
      task: blockedNoW9.task,
      human: worker,
      proof: blockedNoW9.proof,
      targetApp: "peon",
    });
    expect(reverse.eligible).toBe(true);
    expect(reverse.candidate?.appId).toBe("peon");
    expect(reverse.candidate?.valueDelivered).toBe(true);

    const peonPost = buildPeonInternalOpsPosting({
      city: "sf",
      role: "flyer_captain",
      hourlyRateUsd: 35,
      shiftHours: 4,
      existingActiveOpsTasksInCity: 1,
    });
    expect(peonPost.allowed).toBe(true);
    expect(peonPost.requiresW2Agency).toBe(true);
    expect(peonPost.disclosure).toContain("The Network (official)");

    const peonCapped = buildPeonInternalOpsPosting({
      city: "nyc",
      role: "event_host",
      hourlyRateUsd: 40,
      shiftHours: 3,
      existingActiveOpsTasksInCity: 3,
    });
    expect(peonCapped.allowed).toBe(false);

    const exchangeTask = buildNetworkExchangeOpsTask({
      city: "nyc",
      kind: "cohost_dinner",
      dateLabel: "Thursday 7pm",
    });
    expect(exchangeTask.allowed).toBe(true);
    expect(exchangeTask.appId).toBe("ntwrk");
    expect(exchangeTask.minAge).toBe(18);

    const amb = buildCityAmbassadorOnboardingPacket({
      city: "sf",
      appId: "friends",
      campaignId: seeded.campaign.id,
      sequenceNumber: 4,
    });
    expect(amb.batchCode).toBe("SF-AMB-FRIENDS-004");
    expect(amb.requiresW2ForPaidStreetShifts).toBe(true);
    expect(amb.clickwrapUrl).toContain("ops.ntwrk.party");
    expect(amb.referralDestinationUrl).toContain("friends.help");
  });

  test("7. video-factory & social adapter support youtube_shorts, organic sponsored:false manifests, and retention-to-bandit feedback", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    const seeded = await seedCityLaunch(store, "nyc");

    const fetched: Array<{ url: string; body: Record<string, unknown> }> = [];
    const social = new SocialAdapterRegistry({
      clock,
      env: { NODE_ENV: "test", MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4999" },
      fetchFn: (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        fetched.push({ url, body: JSON.parse(rawBody) as Record<string, unknown> });
        return Promise.resolve(
          new Response(JSON.stringify({ id: "yt_short_1", url: "https://www.youtube.com/shorts/yt_short_1" }), { status: 201 }),
        );
      },
    });
    expect(social.getStatus().some((s) => s.platform === "youtube_shorts")).toBe(true);
    const receipt = await social.dispatch({
      platform: "youtube_shorts",
      title: "Why NYC supper clubs beat swipe apps",
      text: "Real neighborhood tables in SoHo this Thursday.",
      mediaUrl: "https://cdn.example/reel.mp4",
      idempotencyKey: "yt-short-key-1",
    });
    expect(receipt.ok).toBe(true);
    expect(fetched[0]?.url).toBe("http://127.0.0.1:4999/social/youtube_shorts/v3/videos");

    const asset = await store.createVideoAsset({
      campaignId: seeded.campaign.id,
      agentId: "agent-venn",
      desireLane: "ideal_friends",
      title: "Organic neighborhood walk clip",
      hook: "How to make 3 real friends in Brooklyn this week",
      script: "Meet at a neighborhood coffee shop Thursday night at friends.help.",
      stage: "measured",
      platform: "youtube_shorts",
      ftcDisclosed: false,
      views: 15_000,
      retention3sPct: 82,
      signups: 14,
    });
    const organicManifest = storedVideoToScriptManifest(
      { ...asset, sponsored: false } as typeof asset & { sponsored: boolean },
    );
    expect(organicManifest.sponsored).toBe(false);

    const evalRes = evaluateStoredVideoRetention(asset);
    const banditUpdate = await applyVideoRetentionToBandit(store, asset, evalRes);
    expect(banditUpdate.verdict).toBe("scale");
    expect(banditUpdate.updated).toBe(true);
    expect(banditUpdate.armId).toBeTruthy();
  });

  test("8. city-launch-engine & bandit persist desireLane on all 5 entities, unify track mapping, avoid exposure double-counting, and resolve arms by channel", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    const seed = buildCityLaunchSeed("nyc");
    expect(seed.starterTasks.some((t) => t.id === "task-nyc-intent-discovery-001" && t.amountCents === 0)).toBe(true);
    expect(seed.starterTasks.some((t) => t.id === "task-nyc-hosted-dinner-001" && t.amountCents === 0)).toBe(true);
    for (const track of seed.campaign.tracks) {
      expect(track.desireLane).toBe(CANONICAL_TRACK_TO_DESIRE_LANE[track.track]);
    }
    for (const arm of CANONICAL_GAME_BANDIT_ARMS) {
      expect(VALID_BANDIT_TRACKS.has(arm)).toBe(true);
    }

    const seeded = await seedCityLaunch(store, "nyc");
    expect(seeded.tasks.every((t) => Boolean(t.desireLane))).toBe(true);
    expect(seeded.banditArms.every((a) => Boolean(a.desireLane))).toBe(true);
    expect(seeded.bdDeals.every((d) => Boolean(d.desireLane))).toBe(true);
    expect(seeded.vipProspects.every((v) => Boolean(v.desireLane))).toBe(true);
    expect(seeded.videoAssets.every((v) => Boolean(v.desireLane))).toBe(true);

    const targetArm = seeded.banditArms.find((a) => a.track === "creator_video")!;
    await applyAttributionToBandit(
      store,
      {
        id: "attr-exp-1",
        campaignId: seeded.campaign.id,
        city: "nyc",
        appId: "slop",
        armId: targetArm.id,
        taskId: null,
        qrBatchCode: null,
        desireLane: targetArm.desireLane,
        eventKind: "outreach_sent",
        count: 10,
        metadata: {},
        createdAt: new Date(clock.now()).toISOString(),
      },
      clock,
    );
    const afterSignup = await applyAttributionToBandit(
      store,
      {
        id: "attr-t2-1",
        campaignId: seeded.campaign.id,
        city: "nyc",
        appId: "slop",
        armId: targetArm.id,
        taskId: null,
        qrBatchCode: null,
        desireLane: targetArm.desireLane,
        eventKind: "signup_verified_adult",
        count: 2,
        metadata: {},
        createdAt: new Date(clock.now()).toISOString(),
      },
      clock,
    );
    expect(afterSignup?.totalContacts).toBe(10);
    expect(afterSignup?.signups).toBe(2);

    const resolved = resolveBanditArmForChannel(seeded.banditArms, { channel: "tiktok" });
    expect(resolved?.track).toBe("creator_video");
  });

  test("a refused campaign action retries on a corrected brief and records one durable draft", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    const campaign = await store.createCampaign({
      slug: "retry-salon", name: "Salon", city: "nyc", appId: "ntwrk", riskZone: "zone_1_green",
      riskDial: "conservative", monthlyBudgetCents: 100_000, dailyCapCents: 10_000, maxTaskCents: 5_000,
      billingArmed: false, slopCashEnabled: false, status: "active",
    });
    await store.upsertAgent({
      id: "agent-operator", personaId: "operator", displayName: "The Operator", appId: "ntwrk", provider: "surplus",
      failoverProvider: "claude", authMode: "api", sessionRef: "surplus:operator", dailyTurnCap: 50, status: "idle",
    });
    const deal = await store.createBdDeal({
      campaignId: campaign.id, city: "nyc", desireLane: "elite_serendipity", venueName: "Mercer Salon Room",
      vertical: "ntwrk", stage: "prospect", offeredCents: 0,
    });
    const task = await store.createTask({
      campaignId: campaign.id, tier: 1, taskKind: "digital_outreach", city: "nyc", title: "Salon pitch",
      briefText: "Prepare a small table.", vendorChannel: "internal", amountCents: 0, payoutRail: "fiat_stripe", status: "drafted",
    });
    const responses = ["empty", "missing", "corrected"];
    const llm: LLM = {
      chat() {
        const outcome = responses.shift();
        return Promise.resolve(JSON.stringify({ actions: outcome === "empty" ? [] : [{
          action: "draft_bd_pitch", dealId: outcome === "missing" ? "unknown" : deal.id,
          subject: "A quiet neighborhood table", body: "Can we book a small table on Tuesday?",
        }] }));
      },
    };
    const manager = () => new AgentLifecycleManager({
      store, clock, dryRun: false, surplusClientFactory: () => llm, env: { NODE_ENV: "test", SURPLUS_API_KEY: "test-key" },
    });
    expect((await manager().runAutopilotTick(campaign.id)).executedActions).toEqual([]);
    expect((await manager().runAutopilotTick(campaign.id)).executedActions).toMatchObject([{ executed: false, reason: "bd_deal_not_found" }]);
    expect((await manager().runAutopilotTick(campaign.id)).skipped).toBe(true);
    await store.updateTask(task.id, { briefText: "Prepare the pitch for Mercer Salon Room." });
    expect((await manager().runAutopilotTick(campaign.id)).executedActions).toMatchObject([{ executed: true, entityId: deal.id }]);
    expect((await manager().runAutopilotTick(campaign.id)).skipped).toBe(true);
    expect((await store.getBdDeal(deal.id))?.notes?.match(/bd_pitch_draft/g)).toHaveLength(1);
  });

  test("9. agent-lifecycle enforces VIP FSM on triage_vip, injects real idle entities, allows luma/eventbrite/partiful, and executes draft_bd_pitch & draft_playbook_reply", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    const campaign = await store.createCampaign({
      slug: "nyc-idle-test",
      name: "NYC Idle Test",
      city: "nyc",
      appId: "all",
      riskZone: "zone_1_green",
      riskDial: "conservative",
      monthlyBudgetCents: 100_000,
      dailyCapCents: 10_000,
      maxTaskCents: 5_000,
      billingArmed: false,
      slopCashEnabled: false,
      status: "active",
    });
    await store.upsertAgent({
      id: "agent-operator",
      personaId: "operator",
      displayName: "The Operator",
      appId: "ntwrk",
      provider: "surplus",
      failoverProvider: "claude",
      authMode: "api",
      sessionRef: "surplus:operator",
      dailyTurnCap: 50,
      status: "idle",
    });
    const deal = await store.createBdDeal({
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "elite_serendipity",
      venueName: "Mercer Salon Room",
      vertical: "ntwrk",
      stage: "prospect",
      offeredCents: 0,
    });
    const vip = await store.createVipProspect({
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "elite_serendipity",
      name: "Dr. Elena Park",
      archetype: "scientist_academic",
      publicSource: "openalex",
      prestigeScore: 88,
      status: "discovered",
    });

    const promptsSeen: string[] = [];
    const fakeLlm: LLM = {
      chat: (messages) => {
        promptsSeen.push(messages.map((m) => m.content).join("\n"));
        return Promise.resolve(
          JSON.stringify({
            actions: [
              { action: "triage_vip", vipId: vip.id, status: "drafted" },
              { action: "triage_vip", vipId: vip.id, status: "scored" },
              {
                action: "draft_bd_pitch",
                dealId: deal.id,
                subject: "Small neighborhood table note",
                body: "Hi there — love your room in SoHo. Happy to bring 6 quiet locals on a slow Tuesday evening.",
              },
              {
                action: "draft_playbook_reply",
                platform: "reddit",
                contactIdentifier: "u/nyc_builder",
                body: "Smaller 4-5 person public hangs in SoHo usually click way faster than giant mixers — picking one consistent weeknight spot makes it easy for newcomers.",
              },
            ],
            summary: "Triaged VIP and drafted safe pitches.",
          }),
        );
      },
    };

    const mgr = new AgentLifecycleManager({
      store,
      clock,
      dryRun: false,
      surplusClientFactory: () => fakeLlm,
      env: { NODE_ENV: "test", SURPLUS_API_KEY: "test-key" },
    });
    const tick = await mgr.runAutopilotTick(campaign.id, { forceIdle: true });
    expect(promptsSeen.some((p) => p.includes(deal.id) && p.includes(vip.id))).toBe(true);

    const actions = tick.executedActions ?? [];
    const legalDraft = actions.find(
      (a) => a.kind === "triage_vip" && a.entityId === vip.id && a.executed,
    );
    expect(legalDraft?.details?.status).toBe("drafted");

    const illegalBackward = actions.find(
      (a) => a.kind === "triage_vip" && a.entityId === vip.id && !a.executed,
    );
    expect(illegalBackward?.reason).toContain("illegal_vip_transition_drafted_to_scored");

    const bdDraft = actions.find((a) => a.kind === "draft_bd_pitch" && a.executed);
    expect(bdDraft?.entityId).toBe(deal.id);

    const playbookDraft = actions.find((a) => a.kind === "draft_playbook_reply" && a.executed);
    expect(playbookDraft?.details?.platform).toBe("reddit");

    const phoneShapedUuid = "6c74fe63-414b-42d7-a1dd-d3ed0261454b";
    const vipWithDigitRun = await store.createVipProspect({
      id: phoneShapedUuid,
      campaignId: campaign.id,
      city: "nyc",
      desireLane: "elite_serendipity",
      name: "Dr. Samira Cho",
      archetype: "scientist_academic",
      publicSource: "openalex",
      prestigeScore: 90,
      status: "discovered",
    });
    const digitRunPayload = JSON.stringify({
      actions: [{ action: "triage_vip", vipId: vipWithDigitRun.id, status: "drafted" }],
      summary: "Triaged VIP with phone-shaped UUID.",
    });
    const digitRunMgr = new AgentLifecycleManager({
      store,
      clock,
      dryRun: false,
      surplusClientFactory: () => ({ chat: () => Promise.resolve(digitRunPayload) }),
      env: { NODE_ENV: "test", SURPLUS_API_KEY: "test-key" },
    });
    const digitRunTick = await digitRunMgr.runAutopilotTick(campaign.id, { forceIdle: true });
    const digitRunAction = (digitRunTick.executedActions ?? []).find(
      (a) => a.kind === "triage_vip" && a.entityId === phoneShapedUuid && a.executed,
    );
    expect(digitRunAction?.details?.status).toBe("drafted");

    const directTurn = await digitRunMgr.dispatchTurn("agent-operator", "Return JSON.", {
      campaignId: campaign.id,
      skipCache: true,
    });
    expect(directTurn.ok).toBe(false);
    expect(directTurn.leakReasons).toContain("contact:phone");

    const bodyLeakMgr = new AgentLifecycleManager({
      store,
      clock,
      dryRun: false,
      surplusClientFactory: () => ({
        chat: () =>
          Promise.resolve(
            JSON.stringify({
              actions: [
                {
                  action: "draft_bd_pitch",
                  dealId: deal.id,
                  subject: "Quick note",
                  body: `Text me at ${phoneShapedUuid} tonight.`,
                },
              ],
              summary: "Drafted pitch.",
            }),
          ),
      }),
      env: { NODE_ENV: "test", SURPLUS_API_KEY: "test-key" },
    });
    const bodyLeakTick = await bodyLeakMgr.runAutopilotTick(campaign.id, { forceIdle: true });
    expect(bodyLeakTick.dispatched.every((d) => !d.ok && d.leakReasons.includes("contact:phone"))).toBe(true);
  });

  test("10. daemon gates bandit rebalance cadence, scopes fallback stop stats to campaign humans, and invokes fiat/discovery/bdAudit hooks", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    await seedCityLaunch(store, "nyc");

    const events: string[] = [];
    let fiatCalls = 0;
    let discoveryCalls = 0;
    let auditCalls = 0;

    const daemon = new MarketingAutopilotDaemon({
      store,
      clock,
      banditRebalanceIntervalMs: 6 * 60 * 60_000,
      banditMinObservationDelta: 5,
      reconcileFiatPayouts: () => {
        fiatCalls += 1;
        return Promise.resolve({ reconciled: 1 });
      },
      runScheduledDiscovery: () => {
        discoveryCalls += 1;
        return Promise.resolve({ leads: 3 });
      },
      dispatchDueBdAudits: () => {
        auditCalls += 1;
        return Promise.resolve({ dispatched: 1 });
      },
      onEvent: (e) => events.push(e.type),
    });

    const tick1 = await daemon.tickNow();
    expect(tick1.campaignsProcessed[0]?.banditArmsRebalanced).toBeGreaterThan(0);
    expect(fiatCalls).toBe(1);
    expect(discoveryCalls).toBe(1);
    expect(auditCalls).toBe(1);
    expect(events).toContain("fiat_payouts_reconciled");
    expect(events).toContain("discovery_run");
    expect(events).toContain("bd_audits_dispatched");

    clock.advance(60_000);
    const tick2 = await daemon.tickNow();
    expect(tick2.campaignsProcessed[0]?.banditArmsRebalanced).toBe(0);

    clock.advance(6 * 60 * 60_000 + 1_000);
    const tick3 = await daemon.tickNow();
    expect(tick3.campaignsProcessed[0]?.banditArmsRebalanced).toBeGreaterThan(0);

    const otherHuman = await store.upsertHuman({
      handleOrEmailHmac: "other-campaign-stopped-human",
      displayLabel: "Other Campaign Stopped",
      channel: "email",
      role: "applicant",
      city: "nyc",
      lowestAge: 29,
      stopped: true,
      banned: false,
    });
    expect(otherHuman.stopped).toBe(true);
    const storeWithoutSqlStop = {
      listCampaigns: (f?: { status?: "draft" | "active" | "paused" | "completed" | "archived"; limit?: number; offset?: number }) => store.listCampaigns(f),
      setRiskDial: (id: string, riskDial: RiskDial, billingArmed?: boolean) =>
        store.setRiskDial(id, riskDial, billingArmed),
      listDevices: (f?: { limit?: number; offset?: number }) => store.listDevices(f),
      releaseDeviceLease: (id: string, holder?: string) => store.releaseDeviceLease(id, holder),
      listOutreachMessages: (f?: { campaignId?: string; limit?: number; offset?: number }) => store.listOutreachMessages(f),
      listHumans: (f?: { city?: string; limit?: number; offset?: number }) => store.listHumans(f),
      resetDailyCounters: () => store.resetDailyCounters(),
    };
    const fallbackDaemon = new MarketingAutopilotDaemon({
      store: storeWithoutSqlStop,
      clock,
      minStopSamples: 1,
    });
    const fallbackTick = await fallbackDaemon.tickNow();
    expect(fallbackTick.campaignsProcessed[0]?.stopSpikeTriggeredLockdown).toBe(false);
  });

  test("11. intake-bridge provides dual human+agent SKILL.md onboarding on all 4 apps, Luma RSVP warm capture, and promoteAndDeliverCandidate", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    const seeded = await seedCityLaunch(store, "nyc");
    const bridge = createIntakeBridge({ store, clock });

    const rsvp = await scoreLumaRsvpCandidate(bridge, {
      campaignId: seeded.campaign.id,
      city: "nyc",
      targetAppId: "friends",
      contactIdentifier: "maya.rsvp@acme.com",
      statedAge: 29,
      eventTitle: "SoHo Thursday 3+3 Supper Club",
      rsvpNote: "Loved meeting everyone at dinner in SoHo — count me in for next Thursday!",
      checkedIn: true,
      explicitPositiveSignal: true,
    });
    expect(rsvp.qualified).toBe(true);
    expect(rsvp.candidate?.valueDelivered).toBe(true);

    const sentEmails: Array<{ to: string; text: string }> = [];
    const delivered = await promoteAndDeliverCandidate(bridge, rsvp.candidate!.id, {
      recipientName: "Maya",
      recipientAddress: "maya.rsvp@acme.com",
      channel: "gmail_local",
      dryRun: false,
      gmailLocal: {
        dispatch: (req) => {
          sentEmails.push({ to: req.to, text: req.text });
          return Promise.resolve({ ok: true, externalRef: "gmail-msg-99" });
        },
      },
    });
    expect(delivered.allowed).toBe(true);
    expect(delivered.entryUrl).toBe("https://friends.help");
    expect(delivered.skillUrl).toBe("https://friends.help/SKILL.md");
    expect(delivered.inviteText).toContain("https://friends.help");
    expect(delivered.inviteText).toContain("https://friends.help/SKILL.md");
    expect(delivered.dualOnboardingText).toContain("https://friends.help/SKILL.md");
    expect(delivered.delivery).toMatchObject({
      ok: true,
      mode: "gmail_local",
      externalRef: "gmail-msg-99",
    });
    expect(sentEmails).toHaveLength(1);
  });
});
