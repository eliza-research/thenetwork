import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createServer, type CorporationOverview, type ObservatoryServer } from "../src/server.ts";

const T = 60_000;
const ADMIN_TOKEN = "corp-admin-token-0123456789abcdef012345";
const ANALYST_TOKEN = "corp-analyst-tok-0123456789abcdef012345";
const SAFETY_TOKEN = "corp-safety-tokn-0123456789abcdef012345";
const REVIEWER_TOKEN = "corp-reviewer-tk-0123456789abcdef012345";

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

let obs: ObservatoryServer;
let base: string;
let dir: string;

const postJson = (path: string, body: unknown, token?: string) =>
  fetch(base + path, {
    method: "POST",
    headers: {
      ...(token ? auth(token) : {}),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "obs-corp-api-"));
  obs = await createServer({
    port: 0,
    development: false,
    tokens: [
      `admin@*:${ADMIN_TOKEN}`,
      `analyst@*:${ANALYST_TOKEN}`,
      `safety@*:${SAFETY_TOKEN}`,
      `reviewer@*:${REVIEWER_TOKEN}`,
    ].join(","),
    audit: { dir: join(dir, "audit") },
    lab: { dir: join(dir, "lab") },
    game: { seed: 3, personas: 20, days: 5, engine: "engine-v1", network: "stub", city: "nyc" },
    peopleUrl: false,
    staffRolesUrl: false,
    mockServicesUrl: false,
  });
  base = obs.url;
}, T);

afterAll(async () => {
  await obs?.stop();
  await rm(dir, { recursive: true, force: true });
});

describe("observatory live corporation HTTP API", () => {
  test("denies unauthenticated (401) and unauthorized role (403) requests across /api/corporation/*", async () => {
    const getPaths = ["/api/corporation/overview"];
    const postPaths = [
      "/api/corporation/cycle",
      "/api/corporation/evolution/signoff",
      "/api/corporation/flywheel/shred",
      "/api/corporation/treasury/vote",
    ];

    for (const p of getPaths) {
      expect((await fetch(base + p)).status).toBe(401);
      expect((await fetch(base + p, { headers: auth("wrong-token") })).status).toBe(401);
      expect((await fetch(base + p, { headers: auth(REVIEWER_TOKEN) })).status).toBe(403);
    }

    for (const p of postPaths) {
      expect((await postJson(p, {})).status).toBe(401);
      expect((await postJson(p, {}, "wrong-token")).status).toBe(401);
      expect((await postJson(p, {}, REVIEWER_TOKEN)).status).toBe(403);
    }

    // Role boundaries: analyst can read overview, but cannot run admin cycle, admin Tier-2 sign-off, or safety shred.
    expect((await fetch(base + "/api/corporation/overview", { headers: auth(ANALYST_TOKEN) })).status).toBe(200);
    expect((await postJson("/api/corporation/cycle", {}, ANALYST_TOKEN)).status).toBe(403);
    expect((await postJson("/api/corporation/evolution/signoff", { proposalId: "evo_t2_treasury_cap_01", decision: "approve", reason: "unauthorized analyst" }, ANALYST_TOKEN)).status).toBe(403);
    expect((await postJson("/api/corporation/flywheel/shred", { memberId: "adult_maya_01" }, ANALYST_TOKEN)).status).toBe(403);

    // Safety cannot run admin-only Tier-2 sign-off or cycle.
    expect((await postJson("/api/corporation/cycle", {}, SAFETY_TOKEN)).status).toBe(403);
    expect((await postJson("/api/corporation/evolution/signoff", { proposalId: "evo_t2_treasury_cap_01", decision: "approve", reason: "unauthorized safety" }, SAFETY_TOKEN)).status).toBe(403);
  });

  test("real mode keeps simulation evidence and commands out of the live console", async () => {
    const real = await createServer({
      port: 0, mode: "real", realOnly: true, platformEnv: "dev", peopleUrl: false,
      tokens: `admin@*:${ADMIN_TOKEN}`, audit: { dir: join(dir, "real-audit") }, real: { url: undefined },
    });
    try {
      const overview = await fetch(real.url + "/api/corporation/overview", { headers: auth(ADMIN_TOKEN) });
      expect(overview.status).toBe(503);
      expect(await overview.json()).toMatchObject({ code: "corporation_simulation_only" });
      for (const endpoint of ["cycle", "evolution/signoff", "flywheel/shred", "treasury/vote"]) {
        const response = await fetch(real.url + "/api/corporation/" + endpoint, {
          method: "POST", headers: { ...auth(ADMIN_TOKEN), "content-type": "application/json" }, body: "{}",
        });
        expect(response.status).toBe(503);
      }
    } finally {
      await real.stop();
    }
  }, T);

  test("GET /api/corporation/overview serves live seeded state across all 8 Minimal-Crypto Fiat-First domains", async () => {
    const res = await fetch(base + "/api/corporation/overview", { headers: auth(ADMIN_TOKEN) });
    expect(res.status).toBe(200);
    const overview = (await res.json()) as CorporationOverview;

    expect(overview.ok).toBe(true);
    expect(overview.allInvariantsHold).toBe(true);
    expect(overview.dayCount).toBe(1);
    expect(overview.dayKey).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // F65 Treasury & Purpose Trust 4/4 clauses
    expect(overview.domains.treasury.cashCents).toBeGreaterThan(0);
    expect(overview.domains.treasury.patronPoolBps).toBeGreaterThan(0);
    expect(overview.domains.treasury.capitalPoolBps).toBeGreaterThan(0);
    expect(overview.domains.treasury.fiatFirstDefault).toBe(true);
    expect(overview.domains.treasury.purposeTrustClauses.allIntact).toBe(true);
    expect(overview.domains.treasury.assemblyVotesCount).toBeGreaterThanOrEqual(2);

    // F66 Sponsorships k>=25
    expect(overview.domains.sponsorship.minCohortK).toBe(25);
    expect(overview.domains.sponsorship.totalDeals).toBeGreaterThanOrEqual(2);
    expect(overview.domains.sponsorship.activeEscrowCents).toBeGreaterThan(0);
    expect(overview.domains.sponsorship.settledCents).toBeGreaterThan(0);

    // F67 Demand Exchange 10% holdout & auto-quarantine
    expect(overview.domains.demandExchange.holdoutPct).toBe(10);
    expect(overview.domains.demandExchange.holdoutRoutedCount).toBeGreaterThanOrEqual(1);
    expect(overview.domains.demandExchange.quarantinedMerchants).toBeGreaterThanOrEqual(1);

    // F68 Compute Pool 4 fiat tiers
    expect(overview.domains.computePool.allowedTiers).toEqual(["WebGPU", "BYOKLocal", "CloudGPU", "VerifiedBounty"]);
    expect(overview.domains.computePool.blockedTiers).toEqual(["ConsumerOAuthPool"]);
    expect(overview.domains.computePool.totalBatches).toBeGreaterThanOrEqual(4);
    expect(overview.domains.computePool.totalPaidCents).toBeGreaterThan(0);

    // F69 Missions 4-tier vesting
    expect(overview.domains.missions.tier1InstantCashCents).toBe(0);
    expect(overview.domains.missions.d7RetentionDays).toBe(7);
    expect(overview.domains.missions.d14RetentionDays).toBe(14);
    expect(overview.domains.missions.d30RetentionDays).toBe(30);
    expect(overview.domains.missions.totalCampaigns).toBeGreaterThanOrEqual(1);

    // F70 Video Outreach 506(b) human-only lock
    expect(overview.domains.videoOutreach.regD506bHumanOnlyLocked).toBe(true);
    expect(overview.domains.videoOutreach.disclosedCalls).toBeGreaterThanOrEqual(1);

    // F71 Self-Evolution Tier-2 pending sign-off queue
    expect(overview.domains.selfEvolution.tier2PendingSignOffCount).toBe(2);

    // F72 Model Flywheel
    expect(overview.domains.modelFlywheel.selfHostMauCrossover).toBe(60_000);
    expect(overview.domains.modelFlywheel.crossoverReached).toBe(false);
    expect(overview.domains.modelFlywheel.generalInferenceRoute).toBe("FrontierApiRoute");
    expect(overview.domains.modelFlywheel.minorJudgeRoute).toBe("FrontierApiRoute");
    expect(overview.domains.modelFlywheel.frontierMinorJudgeLocked).toBe(true);
    expect(overview.domains.modelFlywheel.minorRecordsIncluded).toBe(0);
    expect(overview.domains.modelFlywheel.privateDmRecordsIncluded).toBe(0);
    expect(overview.domains.modelFlywheel.trackedKeys.length).toBeGreaterThanOrEqual(3);
  });

  test("POST /api/corporation/cycle advances live AutonomousCorporation by 1 day and respects >60k MAU crossover", async () => {
    const before = (await (await fetch(base + "/api/corporation/overview", { headers: auth(ADMIN_TOKEN) })).json()) as CorporationOverview;

    const cycle1Res = await postJson("/api/corporation/cycle", {}, ADMIN_TOKEN);
    expect(cycle1Res.status).toBe(200);
    const cycle1 = (await cycle1Res.json()) as { ok: boolean; day: { dayId: string; dayKey: string; activeMau: number; allInvariantsHold: boolean }; overview: CorporationOverview };
    expect(cycle1.ok).toBe(true);
    expect(cycle1.day.allInvariantsHold).toBe(true);
    expect(cycle1.overview.dayCount).toBe(before.dayCount + 1);
    expect(cycle1.overview.dayKey).not.toBe(before.dayKey);
    expect(cycle1.overview.domains.sponsorship.totalDeals).toBeGreaterThan(before.domains.sponsorship.totalDeals);
    expect(cycle1.overview.domains.computePool.totalBatches).toBeGreaterThan(before.domains.computePool.totalBatches);

    // Cross strictly >60k MAU: GeneralAssistantTask moves to SelfHostedOpenRoute while MinorSafetyReviewJudge stays FrontierApiRoute!
    const cycle2Res = await postJson("/api/corporation/cycle", { activeMau: 62_500 }, ADMIN_TOKEN);
    expect(cycle2Res.status).toBe(200);
    const cycle2 = (await cycle2Res.json()) as { ok: boolean; overview: CorporationOverview };
    expect(cycle2.overview.domains.modelFlywheel.crossoverReached).toBe(true);
    expect(cycle2.overview.domains.modelFlywheel.generalInferenceRoute).toBe("SelfHostedOpenRoute");
    expect(cycle2.overview.domains.modelFlywheel.minorJudgeRoute).toBe("FrontierApiRoute");
    expect(cycle2.overview.domains.modelFlywheel.frontierMinorJudgeLocked).toBe(true);
    expect(cycle2.overview.allInvariantsHold).toBe(true);
  });

  test("POST /api/corporation/evolution/signoff enforces mandatory reason, AgeAuthority, and live approve/reject Tier-2 gates", async () => {
    // Missing/short reason rejected
    const noReason = await postJson(
      "/api/corporation/evolution/signoff",
      { proposalId: "evo_t2_treasury_cap_01", decision: "approve", reason: "ok" },
      ADMIN_TOKEN,
    );
    expect(noReason.status).toBe(400);
    expect((await noReason.json()) as { code: string }).toMatchObject({ code: "REASON_REQUIRED" });

    // Minor reviewer rejected by AgeAuthority
    const minorReviewer = await postJson(
      "/api/corporation/evolution/signoff",
      {
        proposalId: "evo_t2_treasury_cap_01",
        decision: "approve",
        reason: "Attempted sign-off by underage reviewer",
        reviewer: "minor_reviewer_17",
        reviewerAge: 17,
      },
      ADMIN_TOKEN,
    );
    expect(minorReviewer.status).toBe(400);
    expect((await minorReviewer.json()) as { code: string }).toMatchObject({ code: "MINOR_EXCLUDED" });

    // Age evidence naming another person does not replace the stored minor reviewer
    for (const [proposalId, decision] of [
      ["evo_t2_treasury_cap_01", "approve"],
      ["evo_t2_leak_guard_02", "reject"],
    ]) {
      const minorRetry = await postJson(
        "/api/corporation/evolution/signoff",
        {
          proposalId,
          decision,
          reason: "Retry by underage reviewer under another person id",
          reviewer: "minor_reviewer_17",
          reviewerAgeEvidence: { personId: "minor_reviewer_17_retry", statedAge: 30 },
        },
        ADMIN_TOKEN,
      );
      expect(minorRetry.status).toBe(400);
    }

    // Single-reviewer approval of Tier-2 proposal blocked (2-of-N Maintainer + T&S Officer required)
    const singleApproval = await postJson(
      "/api/corporation/evolution/signoff",
      {
        proposalId: "evo_t2_treasury_cap_01",
        decision: "approve",
        reason: "Attempt single-reviewer approval without T&S co-approver",
      },
      ADMIN_TOKEN,
    );
    expect(singleApproval.status).toBe(400);
    expect((await singleApproval.json()) as { code: string }).toMatchObject({ code: "TIER2_DUAL_SIGNOFF_REQUIRED" });

    // Valid 2-of-N admin + T&S/Compliance Officer approval merges Tier-2 proposal cleanly
    const approveRes = await postJson(
      "/api/corporation/evolution/signoff",
      {
        proposalId: "evo_t2_treasury_cap_01",
        decision: "approve",
        reason: "Verified Quint/Dafny invariants and Purpose Trust 50/50 caps",
        coApprover: "ts_officer_pat",
      },
      ADMIN_TOKEN,
    );
    expect(approveRes.status).toBe(200);
    const approved = (await approveRes.json()) as { ok: boolean; decision: string; proposal: { state: { phase: string; humanSignedOff: boolean } }; overview: CorporationOverview };
    expect(approved.ok).toBe(true);
    expect(approved.decision).toBe("approved");
    expect(approved.proposal.state.phase).toBe("EvoHumanMerged");
    expect(approved.proposal.state.humanSignedOff).toBe(true);
    expect(approved.overview.domains.selfEvolution.tier2PendingSignOff.some(p => p.proposalId === "evo_t2_treasury_cap_01")).toBe(false);

    // Valid admin rejection removes second Tier-2 proposal from pending queue and blocks re-approval
    const rejectRes = await postJson(
      "/api/corporation/evolution/signoff",
      {
        proposalId: "evo_t2_leak_guard_02",
        decision: "reject",
        reason: "Hold E.164 regex change pending additional canary replay",
      },
      ADMIN_TOKEN,
    );
    expect(rejectRes.status).toBe(200);
    const rejected = (await rejectRes.json()) as { ok: boolean; decision: string; overview: CorporationOverview };
    expect(rejected.ok).toBe(true);
    expect(rejected.decision).toBe("rejected");
    expect(rejected.overview.domains.selfEvolution.tier2PendingSignOff.some(p => p.proposalId === "evo_t2_leak_guard_02")).toBe(false);
    expect(rejected.overview.domains.selfEvolution.tier2RejectedCount).toBeGreaterThanOrEqual(1);

    // Re-approving an already rejected proposal returns 409 ALREADY_DECIDED
    const doubleDecision = await postJson(
      "/api/corporation/evolution/signoff",
      {
        proposalId: "evo_t2_leak_guard_02",
        decision: "approve",
        reason: "Attempting duplicate decision after rejection",
      },
      ADMIN_TOKEN,
    );
    expect(doubleDecision.status).toBe(409);
    expect((await doubleDecision.json()) as { code: string }).toMatchObject({ code: "ALREADY_DECIDED" });
  });

  test("POST /api/corporation/flywheel/shred executes live GDPR Key-Erasure Shredding for an adult member", async () => {
    const before = (await (await fetch(base + "/api/corporation/overview", { headers: auth(SAFETY_TOKEN) })).json()) as CorporationOverview;
    const beforeShreds = before.domains.modelFlywheel.keyErasureShredCount;
    const beforeRecords = before.domains.modelFlywheel.activeAdultRecords;
    const key = before.domains.modelFlywheel.trackedKeys.find(k => k.memberId === "adult_maya_01")!;
    const mismatched = await postJson("/api/corporation/flywheel/shred", { memberId: "other_member", keyId: key.keyId }, SAFETY_TOKEN);
    expect(mismatched.status).toBe(404);
    const wrongOwner = await postJson("/api/corporation/flywheel/shred", {
      memberId: key.memberId,
      ageEvidence: { personId: "other_member" },
    }, SAFETY_TOKEN);
    expect(wrongOwner.status).toBe(404);
    for (const badTarget of [
      { keyId: key.keyId, memberId: true },
      { memberId: key.memberId, keyId: " " },
      { keyId: key.keyId, ageEvidence: [] },
    ]) {
      expect((await postJson("/api/corporation/flywheel/shred", badTarget, SAFETY_TOKEN)).status).toBe(400);
    }

    const shredRes = await postJson(
      "/api/corporation/flywheel/shred",
      { memberId: "adult_maya_01", reason: "member_requested_gdpr_erasure", ageEvidence: { personId: key.memberId, minorSignalAt: 1 } },
      SAFETY_TOKEN,
    );
    expect(shredRes.status).toBe(200);
    const shredded = (await shredRes.json()) as { ok: boolean; memberId: string; keyId: string; purgedRecords: number; overview: CorporationOverview };
    expect(shredded.ok).toBe(true);
    expect(shredded.memberId).toBe("adult_maya_01");
    expect(shredded.purgedRecords).toBeGreaterThanOrEqual(1);
    expect(shredded.overview.domains.modelFlywheel.keyErasureShredCount).toBe(beforeShreds + 1);
    expect(shredded.overview.domains.modelFlywheel.activeAdultRecords).toBe(beforeRecords - shredded.purgedRecords);
    const tracked = shredded.overview.domains.modelFlywheel.trackedKeys.find(k => k.memberId === "adult_maya_01");
    expect(tracked?.status).toBe("KeyErasureShredded");
    expect(tracked?.recordCount).toBe(0);

    // Unknown member returns 404
    const missing = await postJson("/api/corporation/flywheel/shred", { memberId: "nonexistent_member_999" }, SAFETY_TOKEN);
    expect(missing.status).toBe(404);

    const otherOwner = await postJson("/api/corporation/flywheel/shred", {
      memberId: "minor_reviewer_17",
      ageEvidence: { personId: "minor_reviewer_17_retry", statedAge: 30 },
    }, SAFETY_TOKEN);
    expect(otherOwner.status).toBe(404);
    const beforeRevocation = (await (await fetch(base + "/api/corporation/overview", { headers: auth(SAFETY_TOKEN) })).json()) as CorporationOverview;
    const devon = beforeRevocation.domains.modelFlywheel.trackedKeys.find(k => k.memberId === "adult_devon_02");
    expect(devon?.status).toBe("KeyActive");
    expect(devon?.recordCount).toBeGreaterThan(0);

    const revocation = await postJson("/api/corporation/flywheel/shred", {
      memberId: "adult_devon_02", memberAge: 16, ageEvidence: { statedAge: 34 },
    }, SAFETY_TOKEN);
    expect(revocation.status).toBe(200);
    const revoked = (await revocation.json()) as typeof shredded;
    expect(revoked).toMatchObject({ ok: true, memberId: devon?.memberId, keyId: devon?.keyId, purgedRecords: devon?.recordCount });
    expect(revoked.overview.domains.modelFlywheel.trackedKeys.find(k => k.keyId === devon?.keyId))
      .toMatchObject({ status: "KeyErasureShredded", recordCount: 0 });
  });

  test("POST /api/corporation/treasury/vote enforces adult-only, >=60d tenure, <=50 bps cap, Sybil anchor, and 1-adult-1-vote", async () => {
    // Minor rejected
    const minorVote = await postJson(
      "/api/corporation/treasury/vote",
      {
        proposalId: "asm_prop_q4_treasury",
        voterId: "teen_voter_16",
        voterAge: 16,
        tenureDays: 120,
        hasVerifiedIrlOrWork: true,
        delegatedVoteBps: 20,
        choice: "for",
      },
      ADMIN_TOKEN,
    );
    expect(minorVote.status).toBe(400);
    expect((await minorVote.json()) as { code: string }).toMatchObject({ code: "MINOR_EXCLUDED" });

    for (const evidence of [
      { voterAge: 16, ageEvidence: { statedAge: 30 } },
      { voterAge: 30, ageEvidence: { personId: "teen_voter_16_retry", statedAge: 30 } },
    ]) {
      const minorRetry = await postJson(
        "/api/corporation/treasury/vote",
        {
          proposalId: "asm_prop_q4_treasury",
          voterId: "teen_voter_16",
          ...evidence,
          tenureDays: 120,
          hasVerifiedIrlOrWork: true,
          delegatedVoteBps: 20,
          choice: "for",
        },
        ADMIN_TOKEN,
      );
      expect(minorRetry.status).toBe(400);
    }

    // Tenure < 60d rejected
    const shortTenure = await postJson(
      "/api/corporation/treasury/vote",
      {
        proposalId: "asm_prop_q4_treasury",
        voterId: "adult_new_member",
        voterAge: 28,
        tenureDays: 30,
        hasVerifiedIrlOrWork: true,
        delegatedVoteBps: 20,
        choice: "for",
      },
      ADMIN_TOKEN,
    );
    expect(shortTenure.status).toBe(400);
    expect((await shortTenure.json()) as { code: string }).toMatchObject({ code: "TENURE_NOT_MET" });

    // Delegated vote weight > 50 bps rejected
    const overCap = await postJson(
      "/api/corporation/treasury/vote",
      {
        proposalId: "asm_prop_q4_treasury",
        voterId: "adult_whale_attempt",
        voterAge: 33,
        tenureDays: 120,
        hasVerifiedIrlOrWork: true,
        delegatedVoteBps: 75,
        choice: "for",
      },
      ADMIN_TOKEN,
    );
    expect(overCap.status).toBe(400);
    expect((await overCap.json()) as { code: string }).toMatchObject({ code: "VOTE_CAP_EXCEEDED" });

    // Missing verified IRL/work anchor rejected
    const noSybil = await postJson(
      "/api/corporation/treasury/vote",
      {
        proposalId: "asm_prop_q4_treasury",
        voterId: "adult_unverified_sybil",
        voterAge: 31,
        tenureDays: 120,
        hasVerifiedIrlOrWork: false,
        delegatedVoteBps: 25,
        choice: "abstain",
      },
      ADMIN_TOKEN,
    );
    expect(noSybil.status).toBe(400);
    expect((await noSybil.json()) as { code: string }).toMatchObject({ code: "SYBIL_ANCHOR_REQUIRED" });

    // Valid adult ballot accepted
    const validRes = await postJson(
      "/api/corporation/treasury/vote",
      {
        proposalId: "asm_prop_q4_treasury",
        voterId: "adult_priya_03",
        voterAge: 27,
        tenureDays: 95,
        hasVerifiedIrlOrWork: true,
        delegatedVoteBps: 45,
        choice: "for",
      },
      ANALYST_TOKEN,
    );
    expect(validRes.status).toBe(200);
    const valid = (await validRes.json()) as { ok: boolean; vote: { voterId: string; delegatedVoteBps: number }; overview: CorporationOverview };
    expect(valid.ok).toBe(true);
    expect(valid.vote.voterId).toBe("adult_priya_03");
    expect(valid.vote.delegatedVoteBps).toBe(45);
    expect(valid.overview.domains.treasury.recentAssemblyVotes.some(v => v.voterId === "adult_priya_03")).toBe(true);

    // Duplicate vote by same adult rejected (1-adult-1-vote)
    const dupRes = await postJson(
      "/api/corporation/treasury/vote",
      {
        proposalId: "asm_prop_q4_treasury",
        voterId: "adult_priya_03",
        voterAge: 27,
        tenureDays: 95,
        hasVerifiedIrlOrWork: true,
        delegatedVoteBps: 10,
        choice: "against",
      },
      ANALYST_TOKEN,
    );
    expect(dupRes.status).toBe(400);
    expect((await dupRes.json()) as { code: string }).toMatchObject({ code: "ALREADY_VOTED" });
  });

  test("records audit entries for corporation writes and serves Corporation workspace in compiled web bundle", async () => {
    const auditRes = await fetch(base + "/api/audit?limit=100", { headers: auth(ADMIN_TOKEN) });
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as { entries: Array<{ action: string; targetType?: string; ok: boolean }> };
    const corpActions = new Set(auditBody.entries.filter(e => e.targetType === "corporation").map(e => e.action));
    expect(corpActions.has("read_corporation_overview")).toBe(true);
    expect(corpActions.has("corporation_cycle")).toBe(true);
    expect(corpActions.has("corporation_evolution_signoff")).toBe(true);
    expect(corpActions.has("corporation_flywheel_shred")).toBe(true);
    expect(corpActions.has("corporation_treasury_vote")).toBe(true);

    const jsRes = await fetch(base + "/assets/main.js");
    expect(jsRes.status).toBe(200);
    const bundle = await jsRes.text();
    expect(bundle).toContain("Autonomous Corporation");
    expect(bundle).toContain("Advance 1 Autonomous Day");
    expect(bundle).toContain("Key-Erasure Shred");
  });
});
