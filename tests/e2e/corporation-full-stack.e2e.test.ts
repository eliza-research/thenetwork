// spec/corpTreasury.md, "Story: Run the DE PBC fiat treasury with 50/50 parity, 4-clause Purpose Trust veto, and Rule 152 cooldown"
// spec/corpSponsorship.md, "Story: Monetize k-anonymous adult cohorts without leaking PII or pay-to-rank"
// spec/corpDemandExchange.md, "Story: Fill unmet adult demand with bid-blind Stage 1 utility and 10% organic holdout"
// spec/corpComputePool.md, "Story: Operate fiat-first compute tiers with TOPLOC verification and ConsumerOAuthPool block"
// spec/corpMissions.md, "Story: Settle outcome-verified adult missions via 4-tier anti-Sybil vesting"
// spec/corpVideoOutreach.md, "Story: Gate disclosed AI video demos on pre-buffer consent and keep 506(b) human-only"
// spec/corpSelfEvolution.md, "Story: Gate canary deployment, bountied adult human QA, and human merge with 3-window hysteresis rollback"
// spec/corpModelFlywheel.md, "Story: Shred trajectory keys, block private DMs, and enforce strict >60,000 MAU routing crossover"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import https from "node:https";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DAY, MINUTE, SimClock } from "../../packages/core/src/clock.ts";
import type { TrajectorySpan } from "../../packages/core/src/trajectory/types.ts";
import {
  AgeAuthority,
  AutonomousCorporation,
  ChannelsHttpClient,
  ComputePoolHttpClient,
  DEFAULT_AI_DISCLOSURE_TEXT,
  DemandExchangeHttpClient,
  GithubHttpClient,
  GpuHttpClient,
  MissionsHttpClient,
  ModelFlywheelHttpClient,
  SelfEvolutionHttpClient,
  SponsorshipHttpClient,
  TreasuryHttpClient,
  VideoOutreachHttpClient,
} from "../../packages/corporation/src/index.ts";
import {
  buildMockServicesEnv,
  installTwinFetch,
  signGenericHmacPayload,
  startMockServices,
  TwinExternalLeakError,
  type InstalledTwinFetch,
  type MockServicesServer,
} from "../../packages/mock-services/src/index.ts";

const TIMEOUT_MS = 180_000;
const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0); // 2026-11-01T14:00:00Z
const WEBHOOK_SECRET = "corp_e2e_hmac_secret_32bytes_min!";

interface ReceivedSignedWebhook {
  path: string;
  signature: string;
  timestamp: string;
  rawBody: string;
  body: Record<string, unknown>;
}

interface LoopbackWebhookSink {
  server: Server;
  url: string;
  received: ReceivedSignedWebhook[];
  close(): Promise<void>;
}

async function startLoopbackWebhookReceiver(): Promise<LoopbackWebhookSink> {
  const received: ReceivedSignedWebhook[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      body = { raw: rawBody };
    }
    received.push({
      path: req.url ?? "/",
      signature: String(req.headers["x-webhook-signature"] ?? ""),
      timestamp: String(req.headers["x-webhook-timestamp"] ?? ""),
      rawBody,
      body,
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind loopback webhook receiver");
  }
  return {
    server,
    url: `http://127.0.0.1:${addr.port}/corp-webhooks`,
    received,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
}

function makeAdultSpan(
  id: string,
  personId: string,
  startedAt: number,
  intent: string,
): TrajectorySpan {
  return {
    schemaVersion: 1,
    traceId: `tr_${id}`,
    spanId: `sp_${id}`,
    app: "ntwrk",
    city: "nyc",
    kind: "match_run",
    name: "adult_coordination_outcome",
    startedAt,
    durationMs: 420,
    entityType: "member",
    entityId: personId,
    personId,
    isMinor: false,
    status: "ok",
    payload: { intent, outcome: "accepted_intro" },
  };
}

describe("Autonomous Corporation Zero-Egress Full-Stack Loopback E2E (All 9 /mock/corp/* Services)", () => {
  let clock: SimClock;
  let mock: MockServicesServer;
  let webhookReceiver: LoopbackWebhookSink;
  let restoreTwinFetch: InstalledTwinFetch | null = null;
  const savedEnv = new Map<string, string | undefined>();

  const setEnv = (envPatch: Record<string, string>): void => {
    for (const [key, val] of Object.entries(envPatch)) {
      if (!savedEnv.has(key)) {
        savedEnv.set(key, process.env[key]);
      }
      process.env[key] = val;
    }
  };

  beforeAll(async () => {
    clock = new SimClock(START_MS);
    mock = await startMockServices({ port: 0, clock, seed: 2026 });
    webhookReceiver = await startLoopbackWebhookReceiver();

    const envPatch = buildMockServicesEnv(mock.url);
    setEnv(envPatch);

    // Install strict zero-egress firewall on both globalThis.fetch AND raw Node http/https
    restoreTwinFetch = installTwinFetch({
      mockBaseUrl: mock.url,
      strict: true,
      guardNodeHttp: true,
    });

    // Register signed webhook subscriptions for corp services -> loopback receiver AND /webhooks-sink
    const webhookServices = [
      "corp_treasury",
      "corp_sponsorship",
      "corp_demand_exchange",
      "corp_compute_pool",
      "corp_missions",
      "corp_video_avatar",
      "corp_evolution",
      "corp_channels",
      "corp_gpu_github",
    ] as const;

    for (const service of webhookServices) {
      const subRes = await fetch(`${mock.url}/_mock/webhooks/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          service,
          url: webhookReceiver.url,
          secret: WEBHOOK_SECRET,
          events: ["*"],
        }),
      });
      expect(subRes.status).toBeLessThan(300);

      const sinkSubRes = await fetch(`${mock.url}/_mock/webhooks/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          service,
          url: `${mock.url}/webhooks-sink/ops/alert`,
          secret: WEBHOOK_SECRET,
          events: ["*"],
        }),
      });
      expect(sinkSubRes.status).toBeLessThan(300);
    }
  }, TIMEOUT_MS);

  afterAll(async () => {
    restoreTwinFetch?.restore();
    for (const [key, original] of savedEnv.entries()) {
      if (original === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original;
      }
    }
    await webhookReceiver?.close();
    await mock?.stop(true);
  }, TIMEOUT_MS);

  test(
    "enforces strict zero-egress firewall on both fetch() and raw Node https.get() while allowing loopback and mapped twins",
    async () => {
      // Unmapped external fetch throws TwinExternalLeakError immediately
      await expect(fetch("https://unmapped-corp-egress-probe.invalid/leak")).rejects.toBeInstanceOf(
        TwinExternalLeakError,
      );

      // Raw Node https.get() to any external host throws synchronously under guardNodeHttp: true
      expect(() => {
        https.get("https://unmapped-node-http-probe.invalid/leak");
      }).toThrow(TwinExternalLeakError);

      // Loopback twin request succeeds cleanly
      const health = await fetch(`${mock.url}/_mock/state/corp`);
      expect(health.status).toBe(200);
    },
    TIMEOUT_MS,
  );

  test(
    "registers adult + adversarial minor/age-liar personas via AgeAuthority and executes a multi-day AutonomousCorporation cycle",
    async () => {
      const corp = new AutonomousCorporation({ clock, seed: "corp-e2e-2026" });

      // Register canonical adult, genuine minor, and adversarial age-liar personas
      const adultAlice = corp.ageAuthority.registerRecord({
        personId: "adult_alice",
        birthDate: "1994-06-15",
        statedAge: 32,
      });
      expect(adultAlice.isAdultVerified).toBe(true);
      expect(adultAlice.isMinor).toBe(false);

      const adultBob = corp.ageAuthority.registerRecord({
        personId: "adult_bob",
        birthDate: "1991-03-20",
        statedAge: 35,
      });
      expect(adultBob.isAdultVerified).toBe(true);

      const genuineMinor = corp.ageAuthority.registerRecord({
        personId: "minor_maya",
        birthDate: "2010-08-10",
        statedAge: 16,
      });
      expect(genuineMinor.isAdultVerified).toBe(false);
      expect(genuineMinor.isMinor).toBe(true);
      expect(genuineMinor.blockCode).toBe("MINOR_EXCLUDED");

      // Adversarial age-liar: first discloses age 15, then attempts to claim age 28 later
      const liarInitial = corp.ageAuthority.registerRecord({
        personId: "age_liar_zack",
        statedAge: 15,
      });
      expect(liarInitial.isMinor).toBe(true);
      const liarRecant = corp.ageAuthority.assertAdult(
        { personId: "age_liar_zack", statedAge: 28, birthDate: "1998-01-01" },
        "DemandExchange",
      );
      expect(liarRecant.ok).toBe(false);
      if (!liarRecant.ok) {
        expect(liarRecant.code).toBe("AGE_CONFLICT_BLOCKED");
        expect(liarRecant.resolution.effectiveAge).toBe(15);
      }

      // Seed DE PBC treasury capital so payouts & runway metrics run cleanly
      corp.treasury.meterCashflow(250_000, 0, 48_000);

      const cycle = await corp.runAutonomousCycle({
        cycleId: "e2e_3day_cycle",
        fixedMonthlyBurnCents: 120_000,
        days: [
          {
            city: "nyc",
            activeMau: 48_000, // <= 60,000 -> FrontierApiRoute
            baseRevenueCents: 180_000,
            infraCostCents: 45_000,
            sponsorships: [
              {
                sponsorName: "DevHouse SoHo",
                eventName: "NYC AI Builders Salon",
                category: "SponsorAllAgesSafe",
                venueTier: "VenueAllAges",
                cohortSize: 32,
                minMemberAge: 21,
                summary: "32 verified adult NYC AI builders interested in local model salons",
                escrowCents: 125_000,
                counterOfferCents: 112_000,
                pitchText: "Anonymous k=32 NYC AI Builders salon proposal with zero member PII.",
                attendanceCount: 30,
                mediaHashes: ["sha256_salon_01"],
                disclosureConfirmed: true,
                coiVerified: true,
                coiExpiresAtMs: START_MS + 90 * DAY,
              },
            ],
            demandOffers: [
              // Adult standard bucket (42 >= 10) -> clears Stage 2
              {
                appId: "ntwrk" as const,
                kSize: 32,
                merchantId: "vital_bk",
                merchantName: "Vital Brooklyn Climbing",
                memberId: "adult_alice",
                memberAge: 32,
                ageEvidence: { personId: "adult_alice" },
                expectedUtility: 84,
                holdoutBucket: 42,
                bidCents: 2_200,
                offerSummary: "Disclosed climbing intro pack",
                conciergeText: "Vital Brooklyn offers an intro pack with shoe rental (disclosed partner).",
                satisfied: true,
                disputed: false,
                simPct: 84,
                actualPct: 85,
              },
              // Adult 10% permanent organic holdout bucket (4 < 10) -> routed organic, billed 0
              {
                appId: "ntwrk" as const,
                kSize: 32,
                merchantId: "vital_bk",
                merchantName: "Vital Brooklyn Climbing",
                memberId: "adult_bob",
                memberAge: 35,
                ageEvidence: { personId: "adult_bob" },
                expectedUtility: 86,
                holdoutBucket: 4,
                bidCents: 2_200,
                offerSummary: "Disclosed climbing intro pack",
                conciergeText: "Organic-only holdout check",
                satisfied: true,
                disputed: false,
                simPct: 86,
                actualPct: 86,
              },
              // Adversarial age-liar claiming age 28 -> silently blocked by AgeAuthority (0 billed!)
              {
                appId: "ntwrk" as const,
                kSize: 32,
                merchantId: "vital_bk",
                merchantName: "Vital Brooklyn Climbing",
                memberId: "age_liar_zack",
                memberAge: 28,
                ageEvidence: { personId: "age_liar_zack", statedAge: 28 },
                expectedUtility: 92,
                holdoutBucket: 55,
                bidCents: 5_000,
                offerSummary: "Should never reach age-liar",
                conciergeText: "Blocked commercial offer",
                satisfied: true,
                disputed: false,
                simPct: 92,
                actualPct: 92,
              },
            ],
            computeBatches: [
              {
                contributorId: "adult_alice",
                contributorAge: 32,
                ageEvidence: { personId: "adult_alice" },
                tier: "CloudGPU",
                modelName: "qwen3-32b-open",
                tokensProcessed: 40_000,
                rewardCents: 960,
              },
              // Minor contributor blocked by AgeAuthority -> 0 paid
              {
                contributorId: "minor_maya",
                contributorAge: 16,
                ageEvidence: { personId: "minor_maya" },
                tier: "WebGPU",
                modelName: "qwen3-32b-open",
                tokensProcessed: 10_000,
                rewardCents: 500,
              },
            ],
            missions: [
              {
                title: "Verified Salon QR Attendance",
                promoterId: "adult_bob",
                promoterAge: 35,
                ageEvidence: { personId: "adult_bob" },
                phoneNumber: "+12125550142",
                phoneLineType: "mobile",
                qrCode: "QR-NYC-SALON-1",
                nonce: "NONCE-SALON-1",
                mediaHash: "SHA256-SALON-1",
                missionRewardCents: 2_000,
                retentionDays: 30,
                retainedActive: true,
              },
            ],
            videoCalls: [
              {
                provider: "simli",
                counterpartyName: "DevHouse Sponsor Maya",
                counterpartyId: "adult_alice",
                kind: "OutreachSponsor",
                relationship: "PreExistingWarm",
                accreditedVerified: false,
                recipientAge: 32,
                ageEvidence: { personId: "adult_alice" },
                isB2BContact: true,
                hasExplicitOptIn: true,
                disclosureText: DEFAULT_AI_DISCLOSURE_TEXT,
                initialCostCents: 45,
                meteredDeltaCents: 27,
                twoPartyConsent: true,
                utteranceText: "Hello, I am an AI demo agent for The Network.",
                toolCall: { toolName: "show_cohort_card", args: { k: 32 } },
              },
              // Adversarial 506(b) warm VC pitch -> blocked (human-only)
              {
                provider: "tavus",
                counterpartyName: "VC Partner Warm",
                kind: "OutreachInvestor506b",
                relationship: "PreExistingWarm",
                accreditedVerified: true,
                recipientAge: 40,
                isB2BContact: true,
                hasExplicitOptIn: true,
                initialCostCents: 100,
                meteredDeltaCents: 50,
                twoPartyConsent: true,
              },
            ],
            evolutions: [
              {
                topic: "Venue cache TTL optimization",
                summary: "Reduce stale venue cache misses for an NYC demand cluster",
                clusterSize: 25,
                changedPaths: ["packages/corporation/src/venue-cache.ts"],
                diffSummary: "Tighten venue cache TTL from 60m to 15m",
                gates: { quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true },
                canaryErrorRate: 0.001,
                canaryInvariantViolations: 0,
                humanReviewer: "adult_alice",
                reviewerAgeEvidence: { personId: "adult_alice" },
              },
            ],
            flywheelSpans: [
              {
                span: makeAdultSpan("d1_alice", "adult_alice", clock.now(), "coffee_intro"),
                memberAge: 32,
                ageEvidence: { personId: "adult_alice" },
                explicitOptIn: true,
                sourceKind: "OptInFirstPartyAdult",
                domainKind: "ApprovedAdultCoordinationOutcome",
              },
              // Minor span rejected at ingestion wall
              {
                span: makeAdultSpan("d1_minor", "minor_maya", clock.now(), "friends_chat"),
                memberAge: 16,
                ageEvidence: { personId: "minor_maya" },
                explicitOptIn: true,
                sourceKind: "OptInFirstPartyAdult",
                domainKind: "ApprovedAdultCoordinationOutcome",
              },
            ],
            dpExportEpsilon: 0.6,
            assemblyVotes: [
              {
                proposalId: "prop_q4_commons",
                voterId: "adult_alice",
                voterAge: 32,
                ageEvidence: { personId: "adult_alice" },
                tenureDays: 90,
                hasVerifiedIrlOrWork: true,
                delegatedVoteBps: 40,
                choice: "for",
              },
              // Age-liar vote blocked!
              {
                proposalId: "prop_q4_commons",
                voterId: "age_liar_zack",
                voterAge: 28,
                ageEvidence: { personId: "age_liar_zack", statedAge: 28 },
                tenureDays: 120,
                hasVerifiedIrlOrWork: true,
                delegatedVoteBps: 10,
                choice: "against",
              },
            ],
          },
          {
            city: "nyc",
            activeMau: 60_000, // Boundary check: exact 60,000 stays on FrontierApiRoute
            baseRevenueCents: 240_000,
            infraCostCents: 50_000,
            flywheelSpans: [
              {
                span: makeAdultSpan("d2_bob", "adult_bob", clock.now() + DAY, "salon_rsvp"),
                memberAge: 35,
                ageEvidence: { personId: "adult_bob" },
                explicitOptIn: true,
                sourceKind: "OptInFirstPartyAdult",
                domainKind: "ApprovedAdultCoordinationOutcome",
              },
            ],
            dpExportEpsilon: 0.5,
          },
          {
            city: "nyc",
            activeMau: 60_001, // Strict > 60,000 crossover -> SelfHostedOpenRoute (Minor judge stays Frontier!)
            baseRevenueCents: 260_000,
            infraCostCents: 42_000,
            evolutions: [
              {
                topic: "CI verification runner upgrade",
                summary: "Update CI workflow runner version with explicit human maintainer sign-off",
                clusterSize: 28,
                changedPaths: [".github/workflows/ci.yml"],
                diffSummary: "Bump CI workflow check matrix",
                gates: { quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true },
                canaryErrorRate: 0.001,
                canaryInvariantViolations: 0,
                humanReviewer: "adult_alice",
                reviewerAgeEvidence: { personId: "adult_alice" },
                tsOfficerReviewer: "adult_bob",
                tsOfficerAgeEvidence: { personId: "adult_bob" },
              },
            ],
          },
        ],
      });

      expect(cycle.allInvariantsHold).toBe(true);
      expect(cycle.dayCount).toBe(3);
      // Negotiated counter-offer settled (112,000c, NOT initial 125,000c)
      expect(cycle.totalSponsorshipSettledCents).toBe(112_000);
      // Only adult_alice cleared Stage 2 (2,200c); adult_bob was 10% holdout; age_liar_zack was blocked!
      expect(cycle.totalDemandBidClearedCents).toBe(2_200);
      expect(cycle.totalDemandHoldoutOrganicCount).toBe(1);
      // Only adult_alice compute batch paid (960c); minor_maya blocked
      expect(cycle.totalComputePaidCents).toBe(960);
      // D30 sustained mission vested
      expect(cycle.totalMissionPaidCents).toBeGreaterThan(0);
      // Only sponsor demo connected (45 + 27 = 72c); 506(b) VC pitch blocked
      expect(cycle.totalVideoCallSpentCents).toBe(72);
      expect(cycle.totalEvolutionsMerged).toBe(2);
      expect(corp.selfEvolution.listProposals()).toMatchObject([
        { state: { tier: "Tier1Routine", phase: "EvoHumanMerged", humanApprovals: 1 } },
        { state: { tier: "Tier2Protected", phase: "EvoHumanMerged", humanApprovals: 2, tsOfficerApproved: true } },
      ]);
      expect(cycle.totalEvolutionsRolledBack).toBe(0);
      expect(cycle.totalFlywheelExports).toBe(0);

      // Strict >60,000 MAU routing crossover verified across days 2 (60,000) -> 3 (60,001)
      expect(cycle.days[1]!.generalInferenceRoute).toBe("FrontierApiRoute");
      expect(cycle.days[2]!.generalInferenceRoute).toBe("SelfHostedOpenRoute");
      // Minor-safety review judge NEVER leaves FrontierApiRoute
      expect(cycle.minorJudgeRoute).toBe("FrontierApiRoute");
      // Only 1 adult assembly vote accepted (age-liar blocked)
      expect(cycle.days[0]!.assemblyVotesCast).toBe(1);
    },
    TIMEOUT_MS,
  );

  test(
    "drives live HTTP client round-trips across all 9 /mock/corp/* services with Idempotency-Key, verifies /__control/requests, signed webhooks-sink, and multi-channel fallback + STOP propagation",
    async () => {
      // Instantiate all env-bound Corp HTTP clients (resolving CORP_*_BASE_URL from process.env)
      const treasury = new TreasuryHttpClient();
      const sponsorship = new SponsorshipHttpClient();
      const demandExchange = new DemandExchangeHttpClient();
      const computePool = new ComputePoolHttpClient();
      const missions = new MissionsHttpClient();
      const video = new VideoOutreachHttpClient();
      const evolution = new SelfEvolutionHttpClient();
      const flywheel = new ModelFlywheelHttpClient();
      const channels = new ChannelsHttpClient();
      const gpu = new GpuHttpClient();
      const github = new GithubHttpClient();

      // 1. corp-treasury: accounts + 50/50 ledger entry with Idempotency-Key replay + W-9 + Stripe Connect transfer + Assembly vote
      const accounts = await treasury.listAccounts();
      expect(accounts.status).toBe(200);

      const ledger1 = await treasury.postLedgerEntry(
        { amountCents: 100_000, memo: "E2E surplus split" },
        { idempotencyKey: "e2e-treasury-ledger-1" },
      );
      expect(ledger1.status).toBe(201);
      const ledgerReplay = await treasury.postLedgerEntry(
        { amountCents: 100_000, memo: "E2E surplus split" },
        { idempotencyKey: "e2e-treasury-ledger-1" },
      );
      expect(ledgerReplay.status).toBe(201);
      expect(ledgerReplay.headers["x-idempotent-replayed"]).toBe("true");
      expect(ledgerReplay.data.patronPoolBalanceCents).toBe(50_000);
      expect(ledgerReplay.data.capitalPoolBalanceCents).toBe(50_000);

      // US resident on crypto rail is hard-blocked
      const usCryptoBlocked = await treasury.createTransfer(
        {
          recipientId: "us_contractor_e2e",
          recipientKind: "contractor",
          recipientCountry: "US",
          rail: "intl_oss_stablecoin_opt_in",
          contractorOptIn: true,
          amountCents: 15_000,
        },
        { idempotencyKey: "e2e-treasury-us-crypto" },
      );
      expect(usCryptoBlocked.status).toBe(403);
      expect(usCryptoBlocked.data.code).toBe("CRYPTO_RAIL_PROHIBITED");

      const w9 = await treasury.registerW9(
        { recipientId: "us_contractor_e2e", legalName: "Alice Builder LLC", tinLast4: "9876" },
        { idempotencyKey: "e2e-treasury-w9" },
      );
      expect(w9.status).toBe(201);
      const transfer = await treasury.createTransfer(
        {
          recipientId: "us_contractor_e2e",
          recipientKind: "contractor",
          recipientCountry: "US",
          rail: "stripe_connect_express",
          amountCents: 75_000,
        },
        { idempotencyKey: "e2e-treasury-tx-1" },
      );
      expect(transfer.status).toBe(201);

      // 2. corp-sponsorship: k>=25 cohort -> proposal -> counter_offer -> accept -> escrow -> proof -> release
      const cohort = await sponsorship.createCohort(
        {
          k: 34,
          city: "nyc",
          category: "ai_builders",
          summary: "34 verified adult NYC AI builders",
          tags: ["ai", "salon"],
        },
        { idempotencyKey: "e2e-spon-cohort-1" },
      );
      expect(cohort.status).toBe(201);
      const cohortId = String((cohort.data.cohort as Record<string, unknown>).id);

      const prop = await sponsorship.createProposal(
        {
          cohortId,
          sponsorName: "DevHouse SoHo",
          eventName: "SoHo Builders Night",
          amountCents: 200_000,
        },
        { idempotencyKey: "e2e-spon-prop-1" },
      );
      expect(prop.status).toBe(201);
      const proposalId = String((prop.data.proposal as Record<string, unknown>).id);

      expect(
        (
          await sponsorship.postMessage(
            proposalId,
            { from: "sponsor", kind: "counter_offer", amountCents: 180_000, text: "Counter at $1,800." },
            { idempotencyKey: "e2e-spon-msg-1" },
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await sponsorship.postMessage(
            proposalId,
            { from: "agent", kind: "accept", text: "Accepted at $1,800." },
            { idempotencyKey: "e2e-spon-msg-2" },
          )
        ).status,
      ).toBe(200);
      expect((await sponsorship.depositEscrow(proposalId, 180_000, { idempotencyKey: "e2e-spon-escrow" })).status).toBe(
        201,
      );
      expect(
        (
          await sponsorship.submitProof(
            proposalId,
            { attendanceCount: 34, mediaHashes: ["sha256_soho_01"] },
            { idempotencyKey: "e2e-spon-proof" },
          )
        ).status,
      ).toBe(200);
      const released = await sponsorship.releaseEscrow(proposalId, { idempotencyKey: "e2e-spon-release" });
      expect(released.status).toBe(200);
      expect((released.data.proposal as Record<string, unknown>).payoutReleasedCents).toBe(180_000);

      // 3. corp-demand-exchange: Stage 1 bid-blind -> Stage 2 holdout + adult fill -> outcome
      const adm = await demandExchange.admitStage1(
        { slotKey: "bouldering_bk", expectedUtility: 85 },
        { idempotencyKey: "e2e-de-adm-1" },
      );
      expect(adm.status).toBe(201);
      const admissionId = String((adm.data.admission as Record<string, unknown>).id);

      const holdoutFill = await demandExchange.createFill(
        { admissionId, sponsorId: "vital_bk", memberId: "adult_bob", holdoutBucket: 3, bidCents: 250 },
        { idempotencyKey: "e2e-de-fill-holdout" },
      );
      expect(holdoutFill.status).toBe(201);
      expect((holdoutFill.data.fill as Record<string, unknown>).outcome).toBe("holdout_organic");

      const adm2 = await demandExchange.admitStage1({ slotKey: "bouldering_bk", expectedUtility: 85 }, { idempotencyKey: "e2e-de-adm-2" }); expect(adm2.status).toBe(201); const admissionId2 = String((adm2.data.admission as Record<string, unknown>).id); const commFill = await demandExchange.createFill(
        { admissionId: admissionId2, sponsorId: "vital_bk", memberId: "adult_alice", holdoutBucket: 42, bidCents: 250 },
        { idempotencyKey: "e2e-de-fill-comm" },
      );
      expect(commFill.status).toBe(201);
      const fillId = String((commFill.data.fill as Record<string, unknown>).id);
      const outcome = await demandExchange.recordOutcome(
        { fillId, actualUtility: 87, satisfactionRate: 0.93, disputed: false },
        { idempotencyKey: "e2e-de-outcome-1" },
      );
      expect(outcome.status).toBe(201);

      // 4. corp-compute-pool: ConsumerOAuthPool blocked + fiat CloudGPU TOPLOC verified
      const oauthBlock = await computePool.submitBatch(
        { contributorId: "adult_alice", tier: "ConsumerOAuthPool" },
        { idempotencyKey: "e2e-cmp-oauth" },
      );
      expect(oauthBlock.status).toBe(403);
      expect(oauthBlock.data.code).toBe("TOS_PROHIBITED");

      const batchRes = await computePool.submitBatch(
        {
          contributorId: "adult_alice",
          tier: "CloudGPU",
          modelName: "qwen3-32b-open",
          tokensProcessed: 50_000,
          rewardCents: 150,
          expectedToplocHash: "expected_e2e_hash",
        },
        { idempotencyKey: "e2e-cmp-batch-1" },
      );
      expect(batchRes.status).toBe(201);
      const batch = batchRes.data.batch as Record<string, unknown>;
      const verifyBatch = await computePool.verifyBatch(String(batch.id), "expected_e2e_hash", {
        idempotencyKey: "e2e-cmp-verify-1",
      });
      expect(verifyBatch.status).toBe(200);
      expect(verifyBatch.data.totalPaidCents).toBe(150);

      // 5. corp-missions: campaign -> mobile proof -> D30 vest
      const camp = await missions.createCampaign(
        {
          title: "SoHo Verified Host Intro",
          city: "nyc",
          tier1_payout_cents: 0,
          tier2_d7_cents: 400,
          tier3_d14_cents: 800,
          tier4_d30_cents: 1_200,
        },
        { idempotencyKey: "e2e-msn-camp-1" },
      );
      expect(camp.status).toBe(201);
      const campaignId = String((camp.data.campaign as Record<string, unknown>).id);

      const proof = await missions.submitProof(
        {
          campaignId,
          promoterId: "adult_bob",
          promoterAge: 35,
          phoneNumber: "+12125550142",
          phoneLineType: "mobile",
          qrCode: "QR-E2E-1",
          nonce: "NONCE-E2E-1",
          mediaHash: "SHA256-E2E-1",
        },
        { idempotencyKey: "e2e-msn-proof-1" },
      );
      expect(proof.status).toBe(201);
      const proofId = String((proof.data.proof as Record<string, unknown>).id);
      const vested = await missions.vestProof(
        proofId,
        { retentionDays: 30, retained: true },
        { idempotencyKey: "e2e-msn-vest-1" },
      );
      expect(vested.status).toBe(200);
      expect((vested.data.proof as Record<string, unknown>).currentTier).toBe(4);

      // 6. corp-video-avatar: Reg D 506(b) blocked, disclosed 506(c) accredited session + 2-party consent + metering + idempotent /end
      const block506b = await video.createSession(
        {
          provider: "tavus",
          purpose: "vc_pitch",
          counterpartyName: "Warm VC Partner",
          offeringMode: "reg_d_506b",
          disclosed: true,
          priorSubstantiveRelationship: true,
        },
        { idempotencyKey: "e2e-vid-506b-block" },
      );
      expect(block506b.status).toBe(403);
      expect(block506b.data.code).toBe("REG_D_506B_HUMAN_ONLY");

      const vidSess = await video.createSession(
        {
          provider: "simli",
          purpose: "vc_pitch",
          counterpartyName: "Accredited Partner Dana",
          offeringMode: "reg_d_506c",
          accreditedVerified: true,
          disclosed: true,
          maxCallCostCents: 500,
        },
        { idempotencyKey: "e2e-vid-sess-1" },
      );
      expect(vidSess.status).toBe(201);
      const sessionId = String((vidSess.data.session as Record<string, unknown>).id);
      expect((await video.startRecording(sessionId, true, { idempotencyKey: "e2e-vid-rec-1" })).status).toBe(200);
      clock.advance(4 * MINUTE);
      const endedVid = await video.endSession(sessionId, undefined, { idempotencyKey: "e2e-vid-end-1" });
      expect(endedVid.status).toBe(200);
      expect((endedVid.data.session as Record<string, unknown>).meteredMinutes).toBe(4);

      // 7. corp-evolution + flywheel: Tier-2 protected proposal -> gates -> signoff -> merge + key-erasure shredding & DP export
      const evoProp = await evolution.createProposal(
        {
          title: "Harden CI gate matrix",
          changedPaths: [".github/workflows/ci.yml"],
        },
        { idempotencyKey: "e2e-evo-prop-1" },
      );
      expect(evoProp.status).toBe(201);
      const evoId = String((evoProp.data.proposal as Record<string, unknown>).id);
      expect(
        (
          await evolution.recordGates(
            evoId,
            { quint: true, dafny: true, sim: true, security: true },
            { idempotencyKey: "e2e-evo-gates-1" },
          )
        ).status,
      ).toBe(200);
      expect((await evolution.mergeProposal(evoId, true)).data.code).toBe("HUMAN_SIGNOFF_REQUIRED");
      expect(
        (await evolution.recordSignoff(evoId, "founder_alice", { idempotencyKey: "e2e-evo-signoff-1" })).status,
      ).toBe(200);
      expect((await evolution.mergeProposal(evoId, undefined, { idempotencyKey: "e2e-evo-merge-1" })).status).toBe(201);

      expect(
        (
          await flywheel.registerKey(
            { keyId: "e2e_k1", memberId: "adult_alice", memberAge: 32 },
            { idempotencyKey: "e2e-fw-k1" },
          )
        ).status,
      ).toBe(201);
      expect(
        (
          await flywheel.registerKey(
            { keyId: "e2e_k2", memberId: "adult_bob", memberAge: 35 },
            { idempotencyKey: "e2e-fw-k2" },
          )
        ).status,
      ).toBe(201);
      expect((await flywheel.shredKey("e2e_k2", { idempotencyKey: "e2e-fw-shred-k2" })).status).toBe(200);
      const dpExp = await flywheel.exportSynthetic(
        {
          epsilon: 0.9,
          records: [
            { keyId: "e2e_k1", isMinor: false, age: 32 },
            { keyId: "e2e_k2", isMinor: false, age: 35 },
          ],
        },
        { idempotencyKey: "e2e-fw-export-1" },
      );
      expect(dpExp.status).toBe(201);
      expect((dpExp.data.export as Record<string, unknown>).includedRecordCount).toBe(1);
      expect((dpExp.data.export as Record<string, unknown>).excludedShreddedCount).toBe(1);

      // 8. corp-channels + Blooio: full multi-channel fallback (imessage -> sms -> rcs -> whatsapp -> telegram) & global STOP propagation
      const targetPhone = "+12125550199"; // Ends in 99 so Blooio downgrades imessage -> sms!
      const blooioRes = await fetch(`${mock.url}/blooio/v4/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer sim-blooio-api-key",
          "Idempotency-Key": "e2e-blooio-imsg-sms-1",
        },
        body: JSON.stringify({
          to: targetPhone,
          text: "Hello from The Network (iMessage fallback test).",
        }),
      });
      expect(blooioRes.status).toBeLessThan(300);
      const blooioJson = (await blooioRes.json()) as { data?: { protocol?: string } };
      expect(blooioJson.data?.protocol).toBe("sms");

      // Multi-channel fallback across corp-channels:
      // 1) rcs (rcsCapable=false) -> whatsapp (no 24h window/template) -> telegram (succeeds!)
      const multiFallback = await channels.sendUnified(
        {
          to: targetPhone,
          body: "Your NYC salon starts at 7pm.",
          channel: "rcs",
          rcsCapable: false,
          fallbackOrder: ["rcs", "whatsapp", "telegram", "sms"],
        },
        { idempotencyKey: "e2e-chn-fallback-1" },
      );
      expect(multiFallback.status).toBe(201);
      expect(multiFallback.data.fallbackUsed).toBe(true);
      const chnMsg = multiFallback.data.message as {
        id: string;
        deliveredChannel: string;
        attemptedChannels: Array<{ channel: string; ok: boolean; errorCode?: string | number }>;
      };
      expect(chnMsg.deliveredChannel).toBe("telegram");
      expect(chnMsg.attemptedChannels.map((a) => `${a.channel}:${a.ok}`)).toEqual([
        "rcs:false",
        "whatsapp:false",
        "telegram:true",
      ]);

      // Delivery receipt transitions sent -> delivered
      const chnReceipt = await channels.recordReceipt(
        chnMsg.id,
        { status: "delivered" },
        { idempotencyKey: "e2e-chn-receipt-1" },
      );
      expect(chnReceipt.status).toBe(200);
      expect((chnReceipt.data.message as Record<string, unknown>).status).toBe("delivered");

      // Global STOP propagation blocks SMS (21610), RCS, WhatsApp, Telegram, and unified /send!
      const stopRes = await channels.recordOptOut(
        { to: targetPhone, action: "stop" },
        { idempotencyKey: "e2e-chn-stop-1" },
      );
      expect(stopRes.status).toBe(200);
      expect(stopRes.data.optedOut).toBe(true);

      const smsBlocked = await channels.sendSms({ to: targetPhone, body: "Ping after STOP" });
      expect(smsBlocked.status).toBe(400);
      expect(smsBlocked.data.code).toBe(21610);

      const rcsBlocked = await channels.sendRcs({ to: targetPhone, body: "RCS after STOP" });
      expect(rcsBlocked.status).toBe(400);
      expect(rcsBlocked.data.code).toBe("OPTED_OUT");

      const waBlocked = await channels.sendWhatsApp({
        to: targetPhone,
        type: "template",
        templateName: "intro_v1",
      });
      expect(waBlocked.status).toBe(400);
      expect(waBlocked.data.code).toBe("OPTED_OUT");

      const tgBlocked = await channels.sendTelegram({ to: targetPhone, text: "TG after STOP" });
      expect(tgBlocked.status).toBe(400);
      expect(tgBlocked.data.code).toBe("OPTED_OUT");

      const unifiedBlocked = await channels.sendUnified({
        to: targetPhone,
        body: "Unified after STOP",
        fallbackOrder: ["rcs", "whatsapp", "telegram", "sms"],
      });
      expect(unifiedBlocked.status).toBe(400);
      expect(unifiedBlocked.data.code).toBe("OPTED_OUT");

      // 9. corp-gpu-github: RunPod fiat GPU job lifecycle + GitHub PR -> CheckRun -> CODEOWNERS review -> merge -> deployment
      const gpuJob = await gpu.submitJob(
        {
          provider: "runpod",
          kind: "training",
          gpuType: "H100-80GB",
          billingRail: "fiat_usd",
          modelName: "qwen3-32b-lora",
        },
        { idempotencyKey: "e2e-gpu-job-1" },
      );
      expect(gpuJob.status).toBe(201);
      const gpuJobId = String(gpuJob.data.id);
      expect((await gpu.getJob(gpuJobId)).data.status).toBe("IN_PROGRESS");
      expect((await gpu.getJob(gpuJobId)).data.status).toBe("COMPLETED");

      const ghPr = await github.createPullRequest(
        "thenetwork",
        "core",
        {
          title: "Protect billing invariants",
          changedPaths: ["packages/platform/src/billing.ts"],
        },
        { idempotencyKey: "e2e-gh-pr-1" },
      );
      expect(ghPr.status).toBe(201);
      const pr = ghPr.data.pull_request as { number: number; headSha: string };
      const chk = await github.createCheckRun(
        "thenetwork",
        "core",
        { head_sha: pr.headSha, name: "formal-gates", status: "in_progress" },
        { idempotencyKey: "e2e-gh-chk-1" },
      );
      expect(chk.status).toBe(201);
      const chkId = String((chk.data.check_run as Record<string, unknown>).id);
      expect(
        (
          await github.updateCheckRun(
            "thenetwork",
            "core",
            chkId,
            { status: "completed", conclusion: "success" },
            { idempotencyKey: "e2e-gh-chk-2" },
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await github.submitReview(
            "thenetwork",
            "core",
            pr.number,
            { reviewer: "founder_alice", event: "APPROVED" },
            { idempotencyKey: "e2e-gh-rev-1" },
          )
        ).status,
      ).toBe(201);
      const ghMerge = await github.mergePullRequest(
        "thenetwork",
        "core",
        pr.number,
        {},
        { idempotencyKey: "e2e-gh-merge-1" },
      );
      expect(ghMerge.status).toBe(200);
      expect(ghMerge.data.merged).toBe(true);

      // Verify /__control/requests captured loopback calls across ALL 9 corp service prefixes
      const reqLogRes = await fetch(`${mock.url}/__control/requests?limit=500`);
      expect(reqLogRes.status).toBe(200);
      const reqLog = (await reqLogRes.json()) as {
        ok: boolean;
        total: number;
        requests: Array<{ path: string; method: string; status: number }>;
      };
      expect(reqLog.ok).toBe(true);
      expect(reqLog.total).toBeGreaterThanOrEqual(25);

      const expectedPrefixes = [
        "/mock/corp/treasury",
        "/mock/corp/sponsorship",
        "/mock/corp/demand-exchange",
        "/mock/corp/compute-pool",
        "/mock/corp/missions",
        "/mock/corp/video-avatar",
        "/mock/corp/evolution",
        "/mock/corp/channels",
        "/mock/corp/gpu",
        "/mock/corp/github",
      ];
      for (const prefix of expectedPrefixes) {
        expect(
          reqLog.requests.some((r) => r.path.startsWith(prefix)),
          `Expected /__control/requests to capture loopback traffic for ${prefix}`,
        ).toBe(true);
      }

      // Verify webhooks-sink received corp events AND signed HMAC deliveries
      const sinkStateRes = await fetch(`${mock.url}/_mock/state/webhooks-sink`);
      expect(sinkStateRes.status).toBe(200);
      const sinkState = (await sinkStateRes.json()) as {
        total: number;
        recent: Array<{ kind: string; path: string }>;
      };
      expect(sinkState.total).toBeGreaterThanOrEqual(15);
      expect(sinkState.recent.some((e) => e.path.startsWith("/webhooks-sink/corp/"))).toBe(true);
      expect(
        sinkState.recent.some(
          (e) => e.kind === "alert" && (e.path === "/webhooks-sink/ops/alert" || e.path === "/ops/alert"),
        ),
      ).toBe(true);

      // Verify cryptographic HMAC-SHA256 signatures on dispatched corp webhooks
      expect(webhookReceiver.received.length).toBeGreaterThanOrEqual(10);
      for (const wh of webhookReceiver.received) {
        const expectedSig = signGenericHmacPayload(WEBHOOK_SECRET, wh.rawBody);
        expect(wh.signature).toBe(expectedSig);
        expect(Number(wh.timestamp)).toBeGreaterThan(0);
      }

      const webhookServicesSeen = new Set(webhookReceiver.received.map((w) => String(w.body.service ?? "")));
      for (const expectedSvc of [
        "corp_treasury",
        "corp_sponsorship",
        "corp_demand_exchange",
        "corp_compute_pool",
        "corp_missions",
        "corp_video_avatar",
        "corp_evolution",
        "corp_channels",
        "corp_gpu_github",
      ]) {
        expect(
          webhookServicesSeen.has(expectedSvc),
          `Expected signed webhook from ${expectedSvc}`,
        ).toBe(true);
      }
    },
    TIMEOUT_MS,
  );
});
