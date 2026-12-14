// spec/corpComputePool.md, "Story: Assign clean compute work batches only on TOS-compliant tiers"
// spec/corpDemandExchange.md, "Story: Gate offers on bid-blind organic utility, protect the 10% holdout cohort, and exclude minors completely"
// spec/corpDemandExchange.md, "Story: Calibrate simulated response against actual outcomes and auto-quarantine poor merchants"
// spec/corpMissions.md, "Story: Verify growth missions without VoIP abuse, minor payouts, or sentiment-conditioned pay"
// spec/corpModelFlywheel.md, "Story: Protect minors, block private DM exports, enforce adult opt-in and key-erasure shredding, and bound DP-synthetic release"
// spec/corpModelFlywheel.md, "Story: Gate model self-hosting strictly above 60,000 MAU and keep the minor-safety judge on frontier models"
// spec/corpSelfEvolution.md, "Story: Synthesize and verify changes only from fenced, clustered demand"
// spec/corpSelfEvolution.md, "Story: Gate canary deployment on all 4 gates, protect all Tier-2 categories, and roll back failures"
// spec/corpSponsorship.md, "Story: Propose, negotiate, and settle privacy-safe event and venue sponsorships"
// spec/corpTreasury.md, "Story: Meter cashflow, enforce the Purpose Trust Golden Share, and route payouts fiat-first"
// spec/corpTreasury.md, "Story: Enforce 50/50 ownership pool caps, Digital Member Assembly voting limits, and adult-only issuance"
// spec/corpTreasury.md, "Story: Sequence securities offerings under SEC Rule 152"
// spec/corpVideoOutreach.md, "Story: Schedule compliant adult outreach with strict Reg D 506(b) human-only and 506(c) accredited gates"
// spec/corpVideoOutreach.md, "Story: Disclose AI identity upfront under EU AI Act Art. 50 and CA SB 1001, gate recording pre-buffer on two-party consent, and cap call spend"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DAY, MINUTE, SimClock } from "../../core/src/clock.ts";
import { Rng } from "../../core/src/rng.ts";
import type { TrajectorySpan } from "../../core/src/trajectory/types.ts";
import { buildMockServicesEnv, startMockServices, type MockServicesServer } from "../../mock-services/src/index.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import {
  ageFromBirthDate,
  AgeAuthority,
  AutonomousCorporation,
  ChannelsHttpClient,
  classifyAffectedPaths,
  ComputePoolEngine,
  ComputePoolHttpClient,
  computeProofOfWorkDigest,
  createMemoryCorpRepository,
  createPgCorpRepository,
  createPlatformErasureBridge,
  DEFAULT_AI_DISCLOSURE_TEXT,
  DemandExchangeEngine,
  DemandExchangeHttpClient,
  GithubHttpClient,
  GpuHttpClient,
  MAX_ROLLBACK_LATENCY_MS,
  MissionsEngine,
  MissionsHttpClient,
  ModelFlywheelEngine,
  ModelFlywheelHttpClient,
  SelfEvolutionEngine,
  SelfEvolutionHttpClient,
  SponsorshipEngine,
  SponsorshipHttpClient,
  TreasuryEngine,
  TreasuryHttpClient,
  utcDayKey,
  utcIsoString,
  VideoOutreachEngine,
  VideoOutreachHttpClient,
  type PhoneCarrierChecker,
} from "../src/index.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0); // 2026-11-01T14:00:00.000Z

describe("Autonomous Corporation Package — Core Infrastructure (AgeAuthority & CorpRepository)", () => {
  it("computes UTC dates, leap years, and exact calendar ages without wall-clock APIs", () => {
    expect(utcDayKey(Date.UTC(2026, 10, 1, 14, 0, 0))).toBe("2026-11-01");
    expect(utcDayKey(Date.UTC(2024, 1, 29, 23, 59, 59))).toBe("2024-02-29");
    expect(utcIsoString(Date.UTC(2026, 11, 6, 9, 5, 3, 42))).toBe("2026-12-06T09:05:03.042Z");

    // Born 2008-11-02: on 2026-11-01 they are 17 (minor); on 2026-11-02 they turn 18 (adult).
    expect(ageFromBirthDate("2008-11-02", Date.UTC(2026, 10, 1, 12, 0, 0))).toBe(17);
    expect(ageFromBirthDate("2008-11-02", Date.UTC(2026, 10, 2, 0, 0, 0))).toBe(18);
    expect(ageFromBirthDate("2027-01-01", START_MS)).toBeNull();
    expect(ageFromBirthDate("2001-02-29", START_MS)).toBeNull();
  });

  it("enforces youngest-reading-wins in AgeAuthority across birthDate, statedAge, and priorReadings", () => {
    const clock = new SimClock(START_MS);
    const auth = new AgeAuthority({ clock });

    const adult = auth.assertAdult(
      { personId: "p_adult", birthDate: "1996-05-10", statedAge: 30, priorReadings: [30] },
      "Test",
    );
    expect(adult.ok).toBe(true);
    if (adult.ok) expect(adult.age).toBe(30);

    // Youngest reading wins: stated 24, birthDate says 17 -> blocked with AGE_CONFLICT_BLOCKED
    const conflicted = auth.assertAdult(
      { personId: "p_conflict", birthDate: "2009-01-15", statedAge: 24 },
      "Test",
    );
    expect(conflicted.ok).toBe(false);
    if (!conflicted.ok) {
      expect(conflicted.code).toBe("AGE_CONFLICT_BLOCKED");
      expect(conflicted.resolution.effectiveAge).toBe(17);
    }
  });

  it("keeps the engine's own person id and stated age when the caller adds age evidence", () => {
    const clock = new SimClock(START_MS);
    const treasury = new TreasuryEngine({ clock });
    const vote = (voterId: string, voterAge: number, ageEvidence: { personId?: string; statedAge?: number }) =>
      treasury.castAssemblyVote({
        proposalId: "asm_age",
        voterId,
        voterAge,
        ageEvidence,
        tenureDays: 90,
        hasVerifiedIrlOrWork: true,
        delegatedVoteBps: 10,
        choice: "for",
      });

    const olderClaim = vote("teen_16", 16, { statedAge: 30 });
    expect(olderClaim.ok).toBe(false);
    expect(treasury.getState().assemblyVotesRecorded).toBe(0);

    expect(vote("teen_17", 17, {}).ok).toBe(false);
    const otherId = vote("teen_17", 30, { personId: "fresh_id", statedAge: 30 });
    expect(otherId.ok).toBe(false);
    if (!otherId.ok) expect(["AGE_CONFLICT_BLOCKED", "AGE_EVIDENCE_SUBJECT_MISMATCH"]).toContain(otherId.code);
    expect(vote("adult_says_16", 30, { statedAge: 16 }).ok).toBe(false);
    expect(treasury.getState().assemblyVotesRecorded).toBe(0);

    const missions = new MissionsEngine({ clock, rng: new Rng("age-evidence") });
    const camp = missions.createCampaign({
      title: "Park cleanup",
      city: "nyc",
      tier1PayoutCents: 0,
      tier2D7Cents: 400,
      tier3D14Cents: 600,
      tier4D30Cents: 1_000,
      microBoostCapCents: 4_000,
    });
    expect(camp.ok).toBe(true);
    if (!camp.ok) return;
    const proof = missions.submitProof({
      campaignId: camp.campaign.campaignId,
      promoterId: "promo_16",
      promoterAge: 16,
      ageEvidence: { statedAge: 30 },
      phoneNumber: "+12125550144",
      ftcDisclosed: true,
      sentimentConditioned: false,
      qrCode: "QR-AGE",
      nonce: "N-AGE",
      mediaHash: "M-AGE",
    });
    expect(proof.ok).toBe(false);

    const adult = vote("adult_30", 30, { personId: "adult_30", statedAge: 30 });
    expect(adult.ok).toBe(true);
  });

  it("still checks the named reviewer's own age record when sign-off age evidence names another person", () => {
    const clock = new SimClock(START_MS);
    const ageAuthority = new AgeAuthority({ clock });
    ageAuthority.registerRecord({ personId: "reviewer_17", statedAge: 17 });
    ageAuthority.barPerson("barred_reviewer");
    const evo = new SelfEvolutionEngine({ clock, ageAuthority });
    const clustered = evo.clusterDemand({
      topic: "protected_age_patch",
      summary: "Update protected policy rule",
      clusterSize: 28,
      changedPaths: ["packages/core/src/policy.ts"],
    });
    expect(clustered.ok).toBe(true);
    if (!clustered.ok) return;
    const id = clustered.proposal.proposalId;
    expect(
      evo.approveHumanScope(id, {
        threatModelComplete: true,
        alternativeDesigns: ["alt_a", "alt_b"],
        ceoCtoApprover: "founder_ceo",
        complianceApprover: "compliance_officer",
        priorHalfYearCount: 0,
      }).ok,
    ).toBe(true);
    expect(evo.synthesizeSpecPatch(id, "diff").ok).toBe(true);
    expect(evo.verifyGates(id, { quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true }).ok).toBe(true);
    expect(evo.deployCanary(id).ok).toBe(true);
    for (let i = 0; i < 3; i += 1) evo.advanceCanary(id, { errorRate: 0, invariantViolations: 0 });
    expect(
      evo.recordBountiedAdultQa(id, {
        adultTestersVerified: true,
        testerIds: ["qa_adult_1"],
        minorTesterCount: 0,
        stripeUsdFiatOnly: true,
        receiptsComplete: true,
        criticalDefects: 0,
      }).ok,
    ).toBe(true);

    const minor = evo.mergeWithHumanSignOff(id, "reviewer_17", true, { personId: "fresh_id", statedAge: 30 });
    expect(minor.ok).toBe(false);
    if (!minor.ok) expect(["MINOR_EXCLUDED", "AGE_EVIDENCE_SUBJECT_MISMATCH"]).toContain(minor.code);
    const barred = evo.mergeWithHumanSignOff(id, "barred_reviewer", true, { personId: "fresh_id_2", statedAge: 30 });
    expect(barred.ok).toBe(false);
    if (!barred.ok) expect(["PERSON_BARRED", "AGE_EVIDENCE_SUBJECT_MISMATCH"]).toContain(barred.code);
    expect(evo.getProposal(id)?.state.humanSignedOff).toBe(false);

    const adult = evo.mergeWithHumanSignOff(
      id,
      "adult_reviewer",
      true,
      { personId: "adult_reviewer", statedAge: 30 },
      {
        reviewer: "ts_officer_pat",
        role: "ts_compliance_officer",
        reviewerAgeEvidence: { personId: "ts_officer_pat", statedAge: 34 },
      },
    );
    expect(adult.ok).toBe(true);
  });

  it("persists and restores all corporation domains via MemoryCorpRepository", async () => {
    const repo = createMemoryCorpRepository();
    await repo.insertTreasuryLedger({
      id: "led_1",
      city: "nyc",
      appId: "shared",
      entryType: "revenue",
      amountCents: 100_000,
      balanceAfterCents: 100_000,
      currency: "USD",
      idempotencyKey: "idem_led_1",
      referenceId: "ref_1",
      metadata: { source: "sponsor" },
      createdAtMs: START_MS,
    });
    await repo.upsertOwnershipUnit({
      id: "own_1",
      holderId: "h_1",
      holderKind: "member",
      units: 50,
      vestedUnits: 25,
      minorExcluded: true,
      reason: "host_patronage",
      grantedAtMs: START_MS,
      updatedAtMs: START_MS,
    });
    await repo.insertAssemblyVote({
      id: "vote_1",
      proposalId: "asm_1",
      voterId: "v_1",
      choice: "for",
      weightUnits: 10,
      minorExcluded: true,
      castAtMs: START_MS,
    });
    await repo.upsertSponsorshipDeal({
      id: "sp_1",
      sponsorName: "Northstar Roasters",
      city: "nyc",
      appId: "ntwrk",
      status: "completed",
      budgetCents: 45_000,
      spentCents: 45_000,
      disclosureRequired: true,
      minorExcluded: true,
      createdAtMs: START_MS,
      updatedAtMs: START_MS,
    });
    await repo.upsertDemandOffer({
      id: "dm_1",
      city: "nyc",
      appId: "ntwrk",
      desireLane: "coffee",
      kSize: 30,
      epsilonScaled: 100,
      minorExcluded: true,
      offerCents: 400,
      status: "fulfilled",
      topTags: ["coffee"],
      createdAtMs: START_MS,
      expiresAtMs: START_MS + 7 * DAY,
    });
    await repo.upsertComputeBatch({
      id: "cmp_1",
      contributorId: "c_1",
      providerKind: "cloud_gpu",
      modelName: "qwen3-32b-open",
      tokenCount: 20_000,
      toplocDigest: "abc123",
      verified: true,
      payoutCents: 500,
      minorSafetyRoutingProhibited: true,
      minorExcluded: true,
      status: "paid",
      createdAtMs: START_MS,
      verifiedAtMs: START_MS,
    });
    await repo.upsertMission({
      id: "msn_1",
      title: "Verified Host Intro",
      city: "nyc",
      status: "completed",
      tier1PayoutCents: 0,
      d7VestPayoutCents: 500,
      d14VestPayoutCents: 1_000,
      dailyBoostCapCents: 3_000,
      ftcDisclosureRequired: true,
      minorExcluded: true,
      createdAtMs: START_MS,
      updatedAtMs: START_MS,
    });
    await repo.upsertVideoSession({
      id: "vid_1",
      provider: "simli",
      city: "nyc",
      appId: "marketing",
      status: "ended",
      durationSeconds: 240,
      costCents: 180,
      aiDisclosureShown: true,
      minorExcluded: true,
      createdAtMs: START_MS,
      endedAtMs: START_MS + 4 * MINUTE,
    });
    await repo.upsertEvolutionProposal({
      id: "evo_1",
      title: "ics_format",
      proposerId: "agent_1",
      proposalKind: "parameter",
      status: "applied",
      invariantCheckPassed: true,
      touchesMinorSafety: false,
      minorExcluded: true,
      specRef: "packages/core/src/ics.ts",
      createdAtMs: START_MS,
      updatedAtMs: START_MS,
    });
    await repo.insertFlywheelExport({
      id: "fw_1",
      city: "nyc",
      appId: "ntwrk",
      datasetKind: "dpo",
      kSize: 30,
      epsilonScaled: 50,
      rowCount: 30,
      piiScrubbed: true,
      minorExcluded: true,
      objectKey: "clean-room/fw_1.jsonl.enc",
      createdAtMs: START_MS,
    });
    await repo.upsertCostPerMauDaily({
      day: "2026-11-01",
      appId: "shared",
      city: "nyc",
      costCategory: "total",
      activeMau: 10_000,
      totalCostMicros: 500_000_000,
      costPerMauMicros: 50_000,
      throttleMode: "normal",
      updatedAtMs: START_MS,
    });

    const snap = await repo.snapshot();
    const repo2 = createMemoryCorpRepository();
    await repo2.restore(snap);
    expect(await repo2.snapshot()).toEqual(snap);

    // Verify duplicate assembly vote rejected
    await expect(
      repo2.insertAssemblyVote({
        id: "vote_dup",
        proposalId: "asm_1",
        voterId: "v_1",
        choice: "against",
        weightUnits: 1,
        minorExcluded: true,
        castAtMs: START_MS,
      }),
    ).rejects.toThrow(/duplicate vote/i);

  });

  it("MemoryCorpRepository preserves append-only assembly votes, flywheel exports, and idempotency keys across duplicate ids and delimiter collisions", async () => {
    const repo = createMemoryCorpRepository();

    await repo.insertAssemblyVote({
      id: "vote_1",
      proposalId: "asm_1",
      voterId: "alice",
      choice: "for",
      weightUnits: 10,
      minorExcluded: true,
      castAtMs: START_MS,
    });

    await expect(
      repo.insertAssemblyVote({
        id: "vote_1",
        proposalId: "asm_1",
        voterId: "bob",
        choice: "against",
        weightUnits: 50,
        minorExcluded: true,
        castAtMs: START_MS + MINUTE,
      }),
    ).rejects.toThrow(/duplicate vote id/i);

    const votesAfterCollision = await repo.listAssemblyVotes("asm_1");
    expect(votesAfterCollision).toHaveLength(1);
    expect(votesAfterCollision[0]?.voterId).toBe("alice");
    expect(votesAfterCollision[0]?.choice).toBe("for");
    expect(votesAfterCollision[0]?.weightUnits).toBe(10);

    await repo.insertAssemblyVote({
      id: "vote_2",
      proposalId: "asm_1",
      voterId: "bob",
      choice: "against",
      weightUnits: 50,
      minorExcluded: true,
      castAtMs: START_MS + 2 * MINUTE,
    });
    expect(await repo.listAssemblyVotes("asm_1")).toHaveLength(2);

    await expect(
      repo.insertAssemblyVote({
        id: "vote_3",
        proposalId: "asm_1",
        voterId: "alice",
        choice: "abstain",
        weightUnits: 1,
        minorExcluded: true,
        castAtMs: START_MS + 3 * MINUTE,
      }),
    ).rejects.toThrow(/duplicate vote/i);

    await repo.insertAssemblyVote({
      id: "vote_delim_1",
      proposalId: "a::b",
      voterId: "c",
      choice: "for",
      weightUnits: 5,
      minorExcluded: true,
      castAtMs: START_MS,
    });
    await repo.insertAssemblyVote({
      id: "vote_delim_2",
      proposalId: "a",
      voterId: "b::c",
      choice: "against",
      weightUnits: 5,
      minorExcluded: true,
      castAtMs: START_MS,
    });
    expect(await repo.listAssemblyVotes("a::b")).toHaveLength(1);
    expect(await repo.listAssemblyVotes("a")).toHaveLength(1);

    await repo.insertFlywheelExport({
      id: "fw_1",
      city: "nyc",
      appId: "ntwrk",
      datasetKind: "dpo",
      kSize: 30,
      epsilonScaled: 50,
      rowCount: 30,
      piiScrubbed: true,
      minorExcluded: true,
      objectKey: "clean-room/fw_1.jsonl.enc",
      createdAtMs: START_MS,
    });
    await repo.insertFlywheelExport({
      id: "fw_1",
      city: "sf",
      appId: "slop",
      datasetKind: "sft",
      kSize: 99,
      epsilonScaled: 199,
      rowCount: 999,
      piiScrubbed: true,
      minorExcluded: true,
      objectKey: "clean-room/tampered.jsonl.enc",
      createdAtMs: START_MS + MINUTE,
    });
    const exports = await repo.listFlywheelExports();
    expect(exports).toHaveLength(1);
    expect(exports[0]?.objectKey).toBe("clean-room/fw_1.jsonl.enc");
    expect(exports[0]?.rowCount).toBe(30);
    expect(exports[0]?.kSize).toBe(30);

    await repo.insertTreasuryLedger({
      id: "led_empty_1",
      city: "nyc",
      appId: "shared",
      entryType: "revenue",
      amountCents: 1_000,
      balanceAfterCents: 1_000,
      currency: "USD",
      idempotencyKey: "",
      referenceId: "ref_empty_1",
      metadata: {},
      createdAtMs: START_MS,
    });
    await repo.insertTreasuryLedger({
      id: "led_empty_2",
      city: "nyc",
      appId: "shared",
      entryType: "revenue",
      amountCents: 2_000,
      balanceAfterCents: 3_000,
      currency: "USD",
      idempotencyKey: "",
      referenceId: "ref_empty_2",
      metadata: {},
      createdAtMs: START_MS + MINUTE,
    });
    await repo.insertTreasuryLedger({
      id: "led_null_1",
      city: "nyc",
      appId: "shared",
      entryType: "revenue",
      amountCents: 500,
      balanceAfterCents: 1_500,
      currency: "USD",
      idempotencyKey: null,
      referenceId: "ref_null_1",
      metadata: {},
      createdAtMs: START_MS + 2 * MINUTE,
    });
    await repo.insertTreasuryLedger({
      id: "led_null_2",
      city: "nyc",
      appId: "shared",
      entryType: "revenue",
      amountCents: 500,
      balanceAfterCents: 2_000,
      currency: "USD",
      referenceId: "ref_null_2",
      metadata: {},
      createdAtMs: START_MS + 3 * MINUTE,
    });
    const ledgerIds = (await repo.listTreasuryLedger()).map((r) => r.id).sort();
    expect(ledgerIds).toEqual(["led_empty_1", "led_null_1", "led_null_2"]);
  });

  it("MemoryCorpRepository.restore rolls back atomically on invalid snapshots and enforces finite numeric constraints", async () => {
    const repo = createMemoryCorpRepository();
    await repo.insertTreasuryLedger({
      id: "led_keep",
      city: "nyc",
      appId: "shared",
      entryType: "revenue",
      amountCents: 50_000,
      balanceAfterCents: 50_000,
      currency: "USD",
      idempotencyKey: "idem_keep",
      referenceId: "ref_keep",
      metadata: { kept: true },
      createdAtMs: START_MS,
    });
    await repo.insertAssemblyVote({
      id: "vote_keep",
      proposalId: "asm_keep",
      voterId: "voter_keep",
      choice: "for",
      weightUnits: 5,
      minorExcluded: true,
      castAtMs: START_MS,
    });
    await repo.insertFlywheelExport({
      id: "fw_keep",
      city: "nyc",
      appId: "ntwrk",
      datasetKind: "dpo",
      kSize: 30,
      epsilonScaled: 50,
      rowCount: 30,
      piiScrubbed: true,
      minorExcluded: true,
      objectKey: "clean-room/fw_keep.jsonl.enc",
      createdAtMs: START_MS,
    });

    const before = await repo.snapshot();
    const unsupported = await createMemoryCorpRepository().snapshot();
    Reflect.set(unsupported, "version", 2);
    await expect(repo.restore(unsupported)).rejects.toThrow(/unsupported corporation snapshot/i);
    expect(await repo.snapshot()).toEqual(before);

    const corruptSnap = {
      ...before,
      treasuryLedger: [
        {
          id: "led_partial",
          city: "sf",
          appId: "shared" as const,
          entryType: "revenue" as const,
          amountCents: 100,
          balanceAfterCents: 100,
          currency: "USD" as const,
          idempotencyKey: "idem_partial",
          referenceId: "ref_partial",
          metadata: {},
          createdAtMs: START_MS,
        },
      ],
      flywheelExports: [
        {
          id: "fw_bad",
          city: "nyc",
          appId: "ntwrk" as const,
          datasetKind: "dpo" as const,
          kSize: 10,
          epsilonScaled: 50,
          rowCount: 10,
          piiScrubbed: true as const,
          minorExcluded: true as const,
          objectKey: "clean-room/bad.jsonl.enc",
          createdAtMs: START_MS,
        },
      ],
    };

    await expect(repo.restore(corruptSnap)).rejects.toThrow(/k_size/i);
    expect(await repo.snapshot()).toEqual(before);

    await repo.restore(before);
    await repo.restore(before);
    expect(await repo.snapshot()).toEqual(before);

    await expect(
      repo.upsertMission({
        id: "msn_neg_cap",
        title: "Negative Cap Mission",
        city: "nyc",
        status: "active",
        tier1PayoutCents: 0,
        d7VestPayoutCents: 500,
        d14VestPayoutCents: 1_000,
        dailyBoostCapCents: -1,
        ftcDisclosureRequired: true,
        minorExcluded: true,
        createdAtMs: START_MS,
        updatedAtMs: START_MS,
      }),
    ).rejects.toThrow(/daily_boost_cap_cents/i);

    await expect(
      repo.insertTreasuryLedger({
        id: "led_nan",
        city: "nyc",
        appId: "shared",
        entryType: "revenue",
        amountCents: Number.NaN,
        balanceAfterCents: 100,
        currency: "USD",
        metadata: {},
        createdAtMs: START_MS,
      }),
    ).rejects.toThrow(/amount_cents/i);

    await expect(
      repo.insertTreasuryLedger({
        id: "led_inf",
        city: "nyc",
        appId: "shared",
        entryType: "revenue",
        amountCents: 100,
        balanceAfterCents: Number.POSITIVE_INFINITY,
        currency: "USD",
        metadata: {},
        createdAtMs: START_MS,
      }),
    ).rejects.toThrow(/balance_after_cents/i);

    await expect(
      repo.upsertOwnershipUnit({
        id: "own_inf",
        holderId: "h_1",
        holderKind: "member",
        units: Number.POSITIVE_INFINITY,
        vestedUnits: 1,
        minorExcluded: true,
        reason: "inf",
        grantedAtMs: START_MS,
        updatedAtMs: START_MS,
      }),
    ).rejects.toThrow(/units/i);

    await expect(
      repo.upsertDemandOffer({
        id: "dm_frac_eps",
        city: "nyc",
        appId: "ntwrk",
        desireLane: "coffee",
        kSize: 30,
        epsilonScaled: 0.5,
        minorExcluded: true,
        offerCents: 400,
        status: "open",
        topTags: ["coffee"],
        createdAtMs: START_MS,
        expiresAtMs: START_MS + DAY,
      }),
    ).rejects.toThrow(/epsilon_scaled/i);

    await expect(
      repo.upsertComputeBatch({
        id: "cmp_inf",
        contributorId: "c_1",
        providerKind: "cloud_gpu",
        modelName: "qwen",
        tokenCount: Number.POSITIVE_INFINITY,
        toplocDigest: "abc",
        verified: true,
        payoutCents: 100,
        minorSafetyRoutingProhibited: true,
        minorExcluded: true,
        status: "paid",
        createdAtMs: START_MS,
      }),
    ).rejects.toThrow(/token_count/i);

    await expect(
      repo.upsertCostPerMauDaily({
        day: "2026-11-01",
        appId: "shared",
        city: "nyc",
        costCategory: "total",
        activeMau: Number.POSITIVE_INFINITY,
        totalCostMicros: 100,
        costPerMauMicros: 10,
        throttleMode: "normal",
        updatedAtMs: START_MS,
      }),
    ).rejects.toThrow(/active_mau/i);

    let pgQueries = 0;
    const countingSql = Object.assign(
      (() => {
        pgQueries += 1;
        return Promise.resolve([]);
      }) as unknown as SQL,
      { array: (values: readonly unknown[]) => values },
    );
    const pgRepo = createPgCorpRepository(countingSql);
    await expect(
      pgRepo.insertTreasuryLedger({
        id: "led_pg_nan",
        city: "nyc",
        appId: "shared",
        entryType: "revenue",
        amountCents: Number.NaN,
        balanceAfterCents: 100,
        currency: "USD",
        metadata: {},
        createdAtMs: START_MS,
      }),
    ).rejects.toThrow(/amount_cents/i);
    await expect(
      pgRepo.upsertDemandOffer({
        id: "dm_pg_inf",
        city: "nyc",
        appId: "ntwrk",
        desireLane: "coffee",
        kSize: Number.POSITIVE_INFINITY,
        epsilonScaled: 100,
        minorExcluded: true,
        offerCents: 400,
        status: "open",
        topTags: [],
        createdAtMs: START_MS,
        expiresAtMs: START_MS + DAY,
      }),
    ).rejects.toThrow(/demand_offers/i);
    await expect(
      pgRepo.insertFlywheelExport({
        id: "fw_pg_inf",
        city: "nyc",
        appId: "ntwrk",
        datasetKind: "dpo",
        kSize: Number.POSITIVE_INFINITY,
        epsilonScaled: 100,
        rowCount: 10,
        piiScrubbed: true,
        minorExcluded: true,
        objectKey: "clean-room/fw_pg_inf.jsonl.enc",
        createdAtMs: START_MS,
      }),
    ).rejects.toThrow(/flywheel_exports/i);
    await expect(
      pgRepo.upsertCostPerMauDaily({
        day: "2026-11-01",
        appId: "shared",
        city: "nyc",
        costCategory: "total",
        activeMau: Number.POSITIVE_INFINITY,
        totalCostMicros: 100,
        costPerMauMicros: 10,
        throttleMode: "normal",
        updatedAtMs: START_MS,
      }),
    ).rejects.toThrow(/cost_per_mau_daily/i);
    expect(pgQueries).toBe(0);

    expect(await repo.snapshot()).toEqual(before);
  });
});

describe("Autonomous Corporation Package — All 8 Minimal-Crypto Fiat-First Engines (F65–F72)", () => {
  it("F65 day retries keep one running balance and refuse unfunded batches", async () => {
    const corp = new AutonomousCorporation({ clock: new SimClock(START_MS) });
    const day = { dayId: "business-day", city: "nyc", activeMau: 12, baseRevenueCents: 10000, infraCostCents: 500 };
    const first = await corp.runAutonomousDay(day);
    expect.soft(await corp.runAutonomousDay(day)).toEqual(first);
    expect.soft(corp.treasury.getState().cashCents).toBe(9500);
    expect.soft((await corp.repository.listTreasuryLedger()).map(row => row.balanceAfterCents).sort()).toEqual([10000, 9500]);
    await expect.soft(corp.runAutonomousDay({ ...day, baseRevenueCents: 1 })).rejects.toThrow(/different input/);
    const broke = new AutonomousCorporation({ clock: new SimClock(START_MS) });
    await expect.soft(broke.runAutonomousDay({
      ...day, baseRevenueCents: 0, computeBatches: [
        { contributorId: "worker", contributorAge: 30, tier: "CloudGPU", modelName: "qwen3-32b-open",
          tokensProcessed: 25_000, rewardCents: 800 },
      ],
    })).rejects.toThrow(/funds/);
    expect((await broke.repository.snapshot()).computeBatches).toEqual([]);
  });

  it("F65 preserves receipts when another worker opens the next day", async () => {
    const clock = new SimClock(START_MS);
    const repository = createMemoryCorpRepository();
    const run = (dayId: string) => new AutonomousCorporation({ clock, repository }).runAutonomousDay({
      dayId, city: "nyc", activeMau: 10, baseRevenueCents: 5000, infraCostCents: 0,
      treasuryPayouts: [{ payoutId: "repeat", recipientId: "A", recipientAge: 29, amountCents: 50,
        rail: "ACH", isUsResident: true, isOssContractor: false, explicitOptIn: false }],
      assemblyVotes: [{ voteId: "receipt", voterId: "A", voterAge: 29, proposalId: "budget",
        tenureDays: 90, hasVerifiedIrlOrWork: true, delegatedVoteBps: 10, choice: "for" }],
    });
    expect(await run("first")).toMatchObject({ treasuryPayoutsCents: 50, assemblyVotesCast: 1 });
    expect(await run("next")).toMatchObject({ treasuryPayoutsCents: 0, assemblyVotesCast: 0, treasuryCashCents: 9950 });
  });

  it("F65 rejects replayed payment and vote receipts and uses only elapsed clock time", () => {
    const clock = new SimClock(START_MS);
    const treasury = new TreasuryEngine({ clock });
    expect(treasury.meterCashflow(500, 0, 20).ok).toBe(true);
    const payout = {
      payoutId: "pay-1", recipientId: "member", recipientAge: 34, amountCents: 75,
      rail: "ACH" as const, isUsResident: true, isOssContractor: false, explicitOptIn: false,
    };
    expect(treasury.disbursePayout(payout).ok).toBe(true);
    expect.soft(treasury.disbursePayout(payout).ok).toBe(false);
    expect.soft(treasury.getState().cashCents).toBe(425);
    const vote = {
      voteId: "receipt", voterId: "member", voterAge: 34, proposalId: "budget::1",
      tenureDays: 90, hasVerifiedIrlOrWork: true, delegatedVoteBps: 10, choice: "for" as const,
    };
    expect(treasury.castAssemblyVote(vote).ok).toBe(true);
    expect.soft(treasury.castAssemblyVote({ ...vote, voterId: "another" }).ok).toBe(false);
    expect.soft(treasury.castAssemblyVote({ ...vote, proposalId: "budget", voterId: "1::member", voteId: "other" }).ok).toBe(true);
    expect(treasury.startOffering("OfferingRegCF").ok).toBe(true);
    expect(treasury.closeOffering().ok).toBe(true);
    expect.soft(Reflect.apply(treasury.completeCooldown, treasury, [30]).ok).toBe(false);
    clock.advance(30 * DAY);
    expect.soft(treasury.completeCooldown().ok).toBe(true);
  });

  it("F65 preserves the ledger when cents or member counts cannot be represented", () => {
    const treasury = new TreasuryEngine({ clock: new SimClock(START_MS) });
    expect(treasury.meterCashflow(100, 0, 20).ok).toBe(true);
    const before = treasury.getState();
    for (const bad of [0.25, Number.MAX_SAFE_INTEGER, Number.POSITIVE_INFINITY]) {
      expect.soft(treasury.meterCashflow(bad, 0, 20).ok).toBe(false);
    }
    expect.soft(treasury.meterCashflow(0, 0, 0.75).ok).toBe(false);
    expect(treasury.getState()).toEqual(before);
    expect(treasury.getCashflowHistory()).toHaveLength(1);
  });

  it("F65 TreasuryEngine: DE PBC + 4-clause Purpose Trust Golden Share, fiat-first payouts, Digital Member Assembly, 50/50 caps, Rule 152 + Reg A+", () => {
    const clock = new SimClock(START_MS);
    const treasury = new TreasuryEngine({ clock });

    expect(treasury.meterCashflow(500_000, 100_000, 2_000).ok).toBe(true);
    expect(treasury.getState().cashCents).toBe(400_000);

    // Purpose Trust 4-clause Golden Share veto blocks spend if any clause is breached
    const vetoed = treasury.spend(10_000, "OperatingSpend", {
      purposeTrustClauses: {
        freeConsumerBelonging: true,
        zeroPayToRank: false,
        minorCommercialWallIntact: true,
        zeroRawPiiSale: true,
      },
    });
    expect(vetoed.ok).toBe(false);
    if (!vetoed.ok) expect(vetoed.code).toBe("PURPOSE_TRUST_VETO");

    // DE PBC cash dividend requires explicit PBC Board approval + clear Purpose Trust
    const noBoard = treasury.spend(25_000, "PbcCashDividend", { boardApproved: false });
    expect(noBoard.ok).toBe(false);
    if (!noBoard.ok) expect(noBoard.code).toBe("PBC_BOARD_APPROVAL_REQUIRED");

    const okDiv = treasury.spend(25_000, "PbcCashDividend", { boardApproved: true, memo: "Q4 PBC Dividend" });
    expect(okDiv.ok).toBe(true);
    expect(treasury.getState().dividendsPaidCents).toBe(25_000);

    // Fiat-first disbursements work; IntlOssStablecoinOptIn allowed ONLY for non-US OSS contractor with explicit opt-in
    const stripePay = treasury.disbursePayout({
      recipientId: "us_host_1",
      recipientAge: 29,
      amountCents: 15_000,
      rail: "StripeConnect",
      isUsResident: true,
      isOssContractor: false,
      explicitOptIn: false,
    });
    expect(stripePay.ok).toBe(true);
    expect(treasury.getState().fiatPayoutsCount).toBe(1);

    const intlOss = treasury.disbursePayout({
      recipientId: "de_oss_1",
      recipientAge: 31,
      amountCents: 20_000,
      rail: "IntlOssStablecoinOptIn",
      isUsResident: false,
      isOssContractor: true,
      explicitOptIn: true,
    });
    expect(intlOss.ok).toBe(true);
    expect(treasury.getState().intlOssOptInPayoutsCount).toBe(1);

    // Digital Member Assembly: 1-adult-1-vote, >= 60d tenure, <= 50 bps cap
    const lowTenure = treasury.castAssemblyVote({
      proposalId: "asm_q4",
      voterId: "new_member",
      voterAge: 26,
      tenureDays: 30,
      hasVerifiedIrlOrWork: true,
      delegatedVoteBps: 10,
      choice: "for",
    });
    expect(lowTenure.ok).toBe(false);
    if (!lowTenure.ok) expect(lowTenure.code).toBe("TENURE_NOT_MET");

    const okVote = treasury.castAssemblyVote({
      proposalId: "asm_q4",
      voterId: "vet_member",
      voterAge: 28,
      tenureDays: 90,
      hasVerifiedIrlOrWork: true,
      delegatedVoteBps: 50,
      choice: "for",
    });
    expect(okVote.ok).toBe(true);
    expect(treasury.getState().assemblyVotesRecorded).toBe(1);

    // Duplicate vote blocked
    const dupVote = treasury.castAssemblyVote({
      proposalId: "asm_q4",
      voterId: "vet_member",
      voterAge: 28,
      tenureDays: 90,
      hasVerifiedIrlOrWork: true,
      delegatedVoteBps: 10,
      choice: "against",
    });
    expect(dupVote.ok).toBe(false);
    if (!dupVote.ok) expect(dupVote.code).toBe("ALREADY_VOTED");

    // Rule 152 sequential offering lock + 30-day cooldown + Reg A+
    expect(treasury.startOffering("OfferingRegCF").ok).toBe(true);
    expect(treasury.startOffering("OfferingRegAPlus").ok).toBe(false);
    expect(treasury.closeOffering().ok).toBe(true);
    clock.advance(15 * DAY);
    expect(treasury.completeCooldown().ok).toBe(false);
    clock.advance(16 * DAY);
    expect(treasury.completeCooldown().ok).toBe(true);
    expect(treasury.startOffering("OfferingRegAPlus").ok).toBe(true);
    expect(treasury.verifyInvariants()).toBe(true);
  });

  it("F65 TreasuryEngine: rejects duplicate or blank payoutId/voteId and prevents auto-id collisions across runAutonomousDay persistence", async () => {
    const clock = new SimClock(START_MS);
    const corp = new AutonomousCorporation({ clock, seed: "treasury-id-dedup" });

    const day1 = await corp.runAutonomousDay({
      city: "nyc",
      appId: "shared",
      activeMau: 500,
      baseRevenueCents: 100_000,
      infraCostCents: 0,
      treasuryPayouts: [
        {
          payoutId: "pay_dup_1",
          recipientId: "contrib_1",
          recipientAge: 30,
          amountCents: 15_000,
          rail: "StripeConnect",
          isUsResident: true,
          isOssContractor: false,
          explicitOptIn: false,
          memo: "Initial disbursement",
        },
      ],
      assemblyVotes: [
        {
          voteId: "vote_dup_1",
          proposalId: "prop_1",
          voterId: "voter_alice",
          voterAge: 30,
          tenureDays: 120,
          hasVerifiedIrlOrWork: true,
          delegatedVoteBps: 20,
          choice: "for",
        },
      ],
    });
    expect(day1.treasuryPayoutsCents).toBe(15_000);
    expect(day1.assemblyVotesCast).toBe(1);
    expect(corp.treasury.getState().cashCents).toBe(85_000);

    clock.advance(DAY);
    const day2 = await corp.runAutonomousDay({
      city: "nyc",
      appId: "shared",
      activeMau: 500,
      baseRevenueCents: 0,
      infraCostCents: 0,
      treasuryPayouts: [
        {
          payoutId: "pay_dup_1",
          recipientId: "contrib_1",
          recipientAge: 30,
          amountCents: 15_000,
          rail: "StripeConnect",
          isUsResident: true,
          isOssContractor: false,
          explicitOptIn: false,
          memo: "Replayed disbursement",
        },
      ],
      assemblyVotes: [
        {
          voteId: "vote_dup_1",
          proposalId: "prop_1",
          voterId: "voter_bob",
          voterAge: 32,
          tenureDays: 120,
          hasVerifiedIrlOrWork: true,
          delegatedVoteBps: 15,
          choice: "against",
        },
        {
          voteId: "vote_dup_1",
          proposalId: "prop_2",
          voterId: "voter_alice",
          voterAge: 30,
          tenureDays: 120,
          hasVerifiedIrlOrWork: true,
          delegatedVoteBps: 20,
          choice: "abstain",
        },
      ],
    });
    expect(day2.treasuryPayoutsCents).toBe(0);
    expect(day2.assemblyVotesCast).toBe(0);
    expect(corp.treasury.getState().cashCents).toBe(85_000);
    expect(corp.treasury.getState().fiatPayoutsCount).toBe(1);
    expect(corp.treasury.getState().assemblyVotesRecorded).toBe(1);
    expect(corp.treasury.getPayouts()).toHaveLength(1);
    expect(corp.treasury.getAssemblyVotes()).toHaveLength(1);

    const persistedLedger = (await corp.repository.listTreasuryLedger()).filter((r) => r.entryType === "member_distribution");
    expect(persistedLedger).toHaveLength(1);
    expect(persistedLedger[0]?.id).toBe("pay_dup_1");
    expect(persistedLedger[0]?.balanceAfterCents).toBe(85_000);

    const persistedVotes = await corp.repository.listAssemblyVotes();
    expect(persistedVotes).toHaveLength(1);
    expect(persistedVotes[0]?.id).toBe("vote_dup_1");
    expect(persistedVotes[0]?.voterId).toBe("voter_alice");
    expect(persistedVotes[0]?.proposalId).toBe("prop_1");

    const dupPayoutTrim = corp.treasury.disbursePayout({
      payoutId: " pay_dup_1 ",
      recipientId: "contrib_2",
      recipientAge: 29,
      amountCents: 1_000,
      rail: "ACH",
      isUsResident: true,
      isOssContractor: false,
      explicitOptIn: false,
    });
    expect(dupPayoutTrim.ok).toBe(false);
    if (!dupPayoutTrim.ok) expect(dupPayoutTrim.code).toBe("DUPLICATE_PAYOUT_ID");

    const blankPayout = corp.treasury.disbursePayout({
      payoutId: "   ",
      recipientId: "contrib_2",
      recipientAge: 29,
      amountCents: 1_000,
      rail: "ACH",
      isUsResident: true,
      isOssContractor: false,
      explicitOptIn: false,
    });
    expect(blankPayout.ok).toBe(false);
    if (!blankPayout.ok) expect(blankPayout.code).toBe("INVALID_PAYOUT_ID");

    const dupVoteTrim = corp.treasury.castAssemblyVote({
      voteId: " vote_dup_1 ",
      proposalId: "prop_3",
      voterId: "voter_carol",
      voterAge: 29,
      tenureDays: 90,
      hasVerifiedIrlOrWork: true,
      delegatedVoteBps: 10,
      choice: "for",
    });
    expect(dupVoteTrim.ok).toBe(false);
    if (!dupVoteTrim.ok) expect(dupVoteTrim.code).toBe("DUPLICATE_VOTE_ID");

    const blankVote = corp.treasury.castAssemblyVote({
      voteId: "   ",
      proposalId: "prop_3",
      voterId: "voter_carol",
      voterAge: 29,
      tenureDays: 90,
      hasVerifiedIrlOrWork: true,
      delegatedVoteBps: 10,
      choice: "for",
    });
    expect(blankVote.ok).toBe(false);
    if (!blankVote.ok) expect(blankVote.code).toBe("INVALID_VOTE_ID");

    const failedPayout = corp.treasury.disbursePayout({
      payoutId: "pay_retry_ok",
      recipientId: "us_dev",
      recipientAge: 30,
      amountCents: 5_000,
      rail: "IntlOssStablecoinOptIn",
      isUsResident: true,
      isOssContractor: true,
      explicitOptIn: true,
    });
    expect(failedPayout.ok).toBe(false);
    const retriedPayout = corp.treasury.disbursePayout({
      payoutId: "pay_retry_ok",
      recipientId: "us_dev",
      recipientAge: 30,
      amountCents: 5_000,
      rail: "ACH",
      isUsResident: true,
      isOssContractor: true,
      explicitOptIn: false,
    });
    expect(retriedPayout.ok).toBe(true);

    const failedVote = corp.treasury.castAssemblyVote({
      voteId: "vote_retry_ok",
      proposalId: "prop_3",
      voterId: "voter_carol",
      voterAge: 29,
      tenureDays: 10,
      hasVerifiedIrlOrWork: true,
      delegatedVoteBps: 10,
      choice: "for",
    });
    expect(failedVote.ok).toBe(false);
    const retriedVote = corp.treasury.castAssemblyVote({
      voteId: "vote_retry_ok",
      proposalId: "prop_3",
      voterId: "voter_carol",
      voterAge: 29,
      tenureDays: 90,
      hasVerifiedIrlOrWork: true,
      delegatedVoteBps: 10,
      choice: "for",
    });
    expect(retriedVote.ok).toBe(true);

    const autoCorp = new AutonomousCorporation({ clock: new SimClock(START_MS), seed: "treasury-auto-id" });
    const autoDay = await autoCorp.runAutonomousDay({
      city: "nyc",
      appId: "shared",
      activeMau: 200,
      baseRevenueCents: 50_000,
      infraCostCents: 0,
      treasuryPayouts: [
        {
          payoutId: "tr_pay_3",
          recipientId: "auto_1",
          recipientAge: 28,
          amountCents: 2_000,
          rail: "StripeConnect",
          isUsResident: true,
          isOssContractor: false,
          explicitOptIn: false,
        },
        {
          recipientId: "auto_2",
          recipientAge: 28,
          amountCents: 3_000,
          rail: "StripeConnect",
          isUsResident: true,
          isOssContractor: false,
          explicitOptIn: false,
        },
      ],
      assemblyVotes: [
        {
          voteId: "asm_vote_5",
          proposalId: "prop_auto",
          voterId: "auto_v1",
          voterAge: 28,
          tenureDays: 100,
          hasVerifiedIrlOrWork: true,
          delegatedVoteBps: 10,
          choice: "for",
        },
        {
          proposalId: "prop_auto",
          voterId: "auto_v2",
          voterAge: 29,
          tenureDays: 100,
          hasVerifiedIrlOrWork: true,
          delegatedVoteBps: 10,
          choice: "against",
        },
      ],
    });
    expect(autoDay.treasuryPayoutsCents).toBe(5_000);
    expect(autoDay.assemblyVotesCast).toBe(2);
    const autoPayoutIds = autoCorp.treasury.getPayouts().map((p) => p.payoutId);
    expect(autoPayoutIds).toEqual(["tr_pay_3", "tr_pay_4"]);
    const autoVoteIds = autoCorp.treasury.getAssemblyVotes().map((v) => v.voteId);
    expect(new Set(autoVoteIds).size).toBe(2);
    const autoLedger = (await autoCorp.repository.listTreasuryLedger()).filter((r) => r.entryType === "member_distribution");
    expect(autoLedger).toHaveLength(2);
    const autoVotes = await autoCorp.repository.listAssemblyVotes("prop_auto");
    expect(autoVotes).toHaveLength(2);

    const autoVoteCorp = new AutonomousCorporation({ clock: new SimClock(START_MS), seed: "treasury-auto-vote-id" });
    const autoVoteDay = await autoVoteCorp.runAutonomousDay({
      city: "nyc",
      appId: "shared",
      activeMau: 200,
      baseRevenueCents: 0,
      infraCostCents: 0,
      assemblyVotes: [
        {
          voteId: "asm_vote_1",
          proposalId: "prop_auto_seq",
          voterId: "seq_v1",
          voterAge: 28,
          tenureDays: 100,
          hasVerifiedIrlOrWork: true,
          delegatedVoteBps: 10,
          choice: "for",
        },
        {
          proposalId: "prop_auto_seq",
          voterId: "seq_v2",
          voterAge: 29,
          tenureDays: 100,
          hasVerifiedIrlOrWork: true,
          delegatedVoteBps: 10,
          choice: "against",
        },
      ],
    });
    expect(autoVoteDay.assemblyVotesCast).toBe(2);
    expect(autoVoteCorp.treasury.getAssemblyVotes().map((v) => v.voteId)).toEqual(["asm_vote_1", "asm_vote_2"]);
    expect(await autoVoteCorp.repository.listAssemblyVotes("prop_auto_seq")).toHaveLength(2);
    expect(corp.verifyAllInvariants()).toBe(true);
    expect(autoCorp.verifyAllInvariants()).toBe(true);
    expect(autoVoteCorp.verifyAllInvariants()).toBe(true);
  });

  it("F65 TreasuryEngine (#1680): 6-account double-entry balance invariant, 10% post-tax Commons accrual, and 4-state cashflow throttle", () => {
    const clock = new SimClock(START_MS);
    const treasury = new TreasuryEngine({ clock });

    // Fund operating cash via metered cashflow
    expect(treasury.meterCashflow(1_000_000, 200_000, 10_000).ok).toBe(true);
    expect(treasury.getAccountBalances()).toEqual({
      cash_operating: 800_000,
      ar_net60: 0,
      stripe_reserve: 0,
      tax_reserve_26pct: 0,
      commons_payable_10pct: 0,
      ap_payouts: 0,
      totalDebitsCents: 1_200_000,
      totalCreditsCents: 1_200_000,
      balanced: true,
    });

    // Double-entry transfers across all 6 named accounts
    expect(
      treasury.postDoubleEntry({ fromAccount: "CashOperating", toAccount: "ArNet60", entryCents: 50_000 }).ok,
    ).toBe(true);
    expect(
      treasury.postDoubleEntry({ fromAccount: "CashOperating", toAccount: "StripeReserve", entryCents: 40_000 }).ok,
    ).toBe(true);
    expect(
      treasury.postDoubleEntry({ fromAccount: "CashOperating", toAccount: "ApPayouts", entryCents: 30_000 }).ok,
    ).toBe(true);

    // Same-account and overdraft transfers must be refused
    const sameAcc = treasury.postDoubleEntry({
      fromAccount: "CashOperating",
      toAccount: "CashOperating",
      entryCents: 1_000,
    });
    expect(sameAcc.ok).toBe(false);
    const overdraft = treasury.postDoubleEntry({
      fromAccount: "StripeReserve",
      toAccount: "CashOperating",
      entryCents: 99_999,
    });
    expect(overdraft.ok).toBe(false);

    // 10% positive post-tax operating surplus Commons accrual:
    // Negative/zero EBIT and Purpose Trust veto are refused
    const negSurplus = treasury.accrueCommonsSurplus({ preTaxSurplusCents: -50_000 });
    expect(negSurplus.ok).toBe(false);
    if (!negSurplus.ok) expect(negSurplus.code).toBe("NON_POSITIVE_OPERATING_SURPLUS");

    const vetoedCommons = treasury.accrueCommonsSurplus({
      preTaxSurplusCents: 100_000,
      purposeTrustClauses: {
        freeConsumerBelonging: true,
        zeroPayToRank: true,
        minorCommercialWallIntact: false,
        zeroRawPiiSale: true,
      },
    });
    expect(vetoedCommons.ok).toBe(false);
    if (!vetoedCommons.ok) expect(vetoedCommons.code).toBe("PURPOSE_TRUST_VETO");

    // Pre-tax $1,000 (100,000c) -> 26% tax = 26,000c -> post-tax = 74,000c -> 10% Commons = 7,400c
    const accrued = treasury.accrueCommonsSurplus({ preTaxSurplusCents: 100_000 });
    expect(accrued.ok).toBe(true);
    if (accrued.ok) {
      expect(accrued.accrual.taxReserve26PctCents).toBe(26_000);
      expect(accrued.accrual.postTaxSurplusCents).toBe(74_000);
      expect(accrued.accrual.commonsPayable10PctCents).toBe(7_400);
      expect(accrued.accounts.tax_reserve_26pct).toBe(26_000);
      expect(accrued.accounts.commons_payable_10pct).toBe(7_400);
      expect(accrued.accounts.balanced).toBe(true);
      expect(accrued.accounts.totalDebitsCents).toBe(accrued.accounts.totalCreditsCents);
    }

    // 4-state cashflow/margin throttle transitions: NORMAL -> CAUTIOUS -> CONSERVE -> FREEZE_PAID_GROWTH
    const normal = treasury.updateThrottle({ rolling30dCogsPerMauCents: 150, runwayMonths: 18, tsEscalationBps: 700 });
    expect(normal.ok && normal.throttle === "ThrottleNormal" && normal.paidGrowthAllowed && normal.minorSafetyReviewJudgeAllowed).toBe(true);

    const cautious = treasury.updateThrottle({ rolling30dCogsPerMauCents: 195, runwayMonths: 14, tsEscalationBps: 800 });
    expect(cautious.ok && cautious.throttle === "ThrottleCautious" && cautious.paidGrowthAllowed && cautious.minorSafetyReviewJudgeAllowed).toBe(true);

    const conserve = treasury.updateThrottle({ rolling30dCogsPerMauCents: 230, runwayMonths: 10, tsEscalationBps: 900 });
    expect(conserve.ok && conserve.throttle === "ThrottleConserve" && conserve.paidGrowthAllowed && conserve.minorSafetyReviewJudgeAllowed).toBe(true);

    const frozen = treasury.updateThrottle({ rolling30dCogsPerMauCents: 260, runwayMonths: 10, tsEscalationBps: 900 });
    expect(frozen.ok).toBe(true);
    if (frozen.ok) {
      expect(frozen.throttle).toBe("ThrottleFreezePaidGrowth");
      expect(frozen.paidGrowthAllowed).toBe(false);
      expect(frozen.minorSafetyReviewJudgeAllowed).toBe(true);
    }
    expect(treasury.verifyInvariants()).toBe(true);
  });

  it("F66 SponsorshipEngine: fixes counter-offer settlement bug, enforces 21+ alcohol gate, and screens all outbound comms", () => {
    const clock = new SimClock(START_MS);
    const engine = new SponsorshipEngine({ clock });

    // Alcohol venue requires VenueAdult21 AND all attendees >= 21
    const badAlcoholVenue = engine.createCohortCard({
      city: "nyc",
      category: "SponsorAlcoholRestricted",
      venueTier: "VenueAdult18",
      cohortSize: 30,
      minMemberAge: 25,
      summary: "Craft beer tasting for NYC members",
    });
    expect(badAlcoholVenue.ok).toBe(false);
    if (!badAlcoholVenue.ok) expect(badAlcoholVenue.code).toBe("ALCOHOL_VENUE_21_REQUIRED");

    const under21Alcohol = engine.createCohortCard({
      city: "nyc",
      category: "SponsorAlcoholRestricted",
      venueTier: "VenueAdult21",
      cohortSize: 30,
      attendeeEvidences: [{ personId: "att_19", statedAge: 19 }],
      summary: "Wine bar tasting for NYC adults",
    });
    expect(under21Alcohol.ok).toBe(false);
    if (!under21Alcohol.ok) expect(under21Alcohol.code).toBe("ALCOHOL_VENUE_21_REQUIRED");

    // Valid adult cohort + counter-offer settlement fix ($500 -> counter $450 -> settles $450!)
    const cohortRes = engine.createCohortCard({
      city: "nyc",
      category: "SponsorAdultGeneral",
      venueTier: "VenueAdult18",
      cohortSize: 40,
      minMemberAge: 24,
      summary: "40 verified adult builders in SoHo",
      tags: ["builders", "nyc"],
    });
    expect(cohortRes.ok).toBe(true);
    if (!cohortRes.ok) return;

    const dealRes = engine.proposeDeal({
      cohortId: cohortRes.cohort.cohortId,
      sponsorName: "Harbor Espresso",
      eventName: "Builders Breakfast",
      escrowCents: 50_000,
      pitchText: "Sponsoring our anonymous adult builders breakfast with full disclosure.",
    });
    expect(dealRes.ok).toBe(true);
    if (!dealRes.ok) return;

    const counterRes = engine.recordNegotiationMessage(dealRes.deal.dealId, {
      from: "sponsor",
      kind: "counter_offer",
      amountCents: 45_000,
      text: "We can fund $450 for coffee and pastries.",
    });
    expect(counterRes.ok).toBe(true);
    if (!counterRes.ok) return;
    expect(counterRes.deal.state.initialEscrowCents).toBe(50_000);
    expect(counterRes.deal.state.escrowCents).toBe(45_000);
    expect(counterRes.deal.state.counterOfferCount).toBe(1);
    expect(counterRes.deal.negotiatedAmountCents).toBe(45_000);

    // Deposit $500 against $450 negotiated escrow -> activates and tracks $50 refund
    const actRes = engine.activateDeal(dealRes.deal.dealId, {
      contractSigned: true,
      coiVerified: true,
      coiExpiresAtMs: clock.now() + 90 * DAY,
      escrowDepositedCents: 50_000,
    });
    expect(actRes.ok).toBe(true);

    // Counter-offer after activation MUST be blocked
    const lateCounter = engine.recordNegotiationMessage(dealRes.deal.dealId, {
      from: "sponsor",
      kind: "counter_offer",
      amountCents: 20_000,
      text: "Try lowering escrow after contract signed",
    });
    expect(lateCounter.ok).toBe(false);
    if (!lateCounter.ok) expect(lateCounter.code).toBe("COUNTER_OFFER_BLOCKED_AFTER_ACTIVATION");

    expect(
      engine.verifyFulfillment(dealRes.deal.dealId, {
        attendanceCount: 38,
        mediaHashes: ["sha256_event_photo"],
        disclosureConfirmed: true,
      }).ok,
    ).toBe(true);

    const settled = engine.settleDeal(dealRes.deal.dealId);
    expect(settled.ok).toBe(true);
    if (settled.ok) {
      expect(settled.settledCents).toBe(45_000);
      expect(settled.directEventCogsCents).toBe(18_900);
      expect(settled.refundCents).toBe(5_000);
    }
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("F66 #1688 SponsorshipEngine: enforces CGL/Host Liquor COI expiry gate, off-by-default adult-only lead-share opt-in, and direct TreasuryEngine 42% event COGS booking", () => {
    // spec/corpSponsorship.md, "Activation requires a verified non-expired CGL and Host Liquor COI, and attendee lead sharing is off by default and adult-only"
    const clock = new SimClock(START_MS);
    const ageAuthority = new AgeAuthority({ clock });
    const treasury = new TreasuryEngine({ clock, ageAuthority });
    const engine = new SponsorshipEngine({ clock, ageAuthority, treasury });

    // 1. Alcohol-restricted 21+ cohort + proposal
    const alcoholCohort = engine.createCohortCard({
      city: "nyc",
      category: "SponsorAlcoholRestricted",
      venueTier: "VenueAdult21",
      cohortSize: 32,
      minMemberAge: 25,
      summary: "32 verified 21+ NYC builders in SoHo",
      tags: ["nyc", "builders"],
    });
    expect(alcoholCohort.ok).toBe(true);
    if (!alcoholCohort.ok) return;

    const dealRes = engine.proposeDeal({
      dealId: "deal_1688_coi_cogs",
      cohortId: alcoholCohort.cohort.cohortId,
      sponsorName: "Vesper Spirits Co.",
      eventName: "SoHo Builders Reception",
      escrowCents: 250_000,
      pitchText: "Sponsoring our 21+ SoHo builders reception with full FTC disclosure.",
    });
    expect(dealRes.ok).toBe(true);
    if (!dealRes.ok) return;

    // 1a. Missing / unverified COI -> blocked
    const unverifiedCoi = engine.activateDeal(dealRes.deal.dealId, {
      contractSigned: true,
      coiVerified: false,
      coiExpiresAtMs: clock.now() + 30 * DAY,
      hostLiquorCovered: true,
    });
    expect(unverifiedCoi.ok).toBe(false);
    if (!unverifiedCoi.ok) expect(unverifiedCoi.code).toBe("COI_MISSING_OR_EXPIRED");

    // 1b. Expired COI (past and exact boundary nowMs) -> blocked
    const expiredCoi = engine.activateDeal(dealRes.deal.dealId, {
      contractSigned: true,
      coiVerified: true,
      coiExpiresAtMs: clock.now() - 1,
      hostLiquorCovered: true,
    });
    expect(expiredCoi.ok).toBe(false);
    if (!expiredCoi.ok) expect(expiredCoi.code).toBe("COI_MISSING_OR_EXPIRED");

    const boundaryCoi = engine.activateDeal(dealRes.deal.dealId, {
      contractSigned: true,
      coiVerified: true,
      coiExpiresAtMs: clock.now(),
      hostLiquorCovered: true,
    });
    expect(boundaryCoi.ok).toBe(false);
    if (!boundaryCoi.ok) expect(boundaryCoi.code).toBe("COI_MISSING_OR_EXPIRED");

    // 1c. Alcohol venue missing Host Liquor Liability rider -> blocked
    const missingLiquorCoi = engine.activateDeal(dealRes.deal.dealId, {
      contractSigned: true,
      coiVerified: true,
      coiExpiresAtMs: clock.now() + 60 * DAY,
      hostLiquorCovered: false,
    });
    expect(missingLiquorCoi.ok).toBe(false);
    if (!missingLiquorCoi.ok) expect(missingLiquorCoi.code).toBe("COI_HOST_LIQUOR_REQUIRED");

    // 1d. Verified CGL + Host Liquor COI expiring after Clock nowMs -> activates cleanly
    const validActivation = engine.activateDeal(dealRes.deal.dealId, {
      contractSigned: true,
      coiVerified: true,
      coiExpiresAtMs: clock.now() + 60 * DAY,
      hostLiquorCovered: true,
      coiPolicyId: "CGL-HL-2026-0091",
    });
    expect(validActivation.ok).toBe(true);
    if (!validActivation.ok) return;
    expect(validActivation.deal.state.coiVerified).toBe(true);
    expect(validActivation.deal.state.coiActiveAtActivation).toBe(true);
    expect(validActivation.deal.coi?.policyId).toBe("CGL-HL-2026-0091");

    // 2. Explicit off-by-default attendee lead-share opt-in toggle & minor exclusion
    // 2a. Adult RSVP with omitted toggle -> default-off, zero PII in sponsor recap
    const defaultOffAdult = engine.recordAttendeeLeadShare({
      dealId: dealRes.deal.dealId,
      attendeeId: "att_adult_default_off",
      attendeeAge: 31,
      workEmail: "private.alice@company.example",
    });
    expect(defaultOffAdult.ok).toBe(true);
    if (defaultOffAdult.ok) expect(defaultOffAdult.optedIn).toBe(false);

    // 2b. Minor (16yo) attempting explicit opt-in -> hard blocked
    const minorAttempt = engine.recordAttendeeLeadShare({
      dealId: dealRes.deal.dealId,
      attendeeId: "att_minor_16",
      attendeeAge: 16,
      workEmail: "teen@school.example",
      attendeeLeadShareOptIn: true,
    });
    expect(minorAttempt.ok).toBe(false);
    if (!minorAttempt.ok) expect(minorAttempt.code).toBe("MINOR_LEAD_SHARE_PROHIBITED");

    // 2c. Under-21 adult (19yo) on 21+ alcohol event -> blocked
    const under21Attempt = engine.recordAttendeeLeadShare({
      dealId: dealRes.deal.dealId,
      attendeeId: "att_19",
      attendeeAge: 19,
      workEmail: "nineteen@company.example",
      attendeeLeadShareOptIn: true,
    });
    expect(under21Attempt.ok).toBe(false);

    // 2d. Verified 21+ adult explicitly opts in -> included in sponsor recap ONLY
    const optInAdult = engine.recordAttendeeLeadShare({
      dealId: dealRes.deal.dealId,
      attendeeId: "att_adult_opt_in",
      attendeeAge: 29,
      workEmail: "bob.eng@devtools.example",
      attendeeLeadShareOptIn: true,
    });
    expect(optInAdult.ok).toBe(true);
    if (optInAdult.ok) {
      expect(optInAdult.optedIn).toBe(true);
      expect(optInAdult.deal.state.attendeeLeadShareOptInCount).toBe(1);
    }

    // Verify public deal snapshot never leaks raw attendee emails
    expect(JSON.stringify(engine.getDeal(dealRes.deal.dealId))).not.toContain("private.alice@company.example");
    expect(JSON.stringify(engine.getDeal(dealRes.deal.dealId))).not.toContain("bob.eng@devtools.example");

    const recapRes = engine.exportOptInLeadShareRecap(dealRes.deal.dealId);
    expect(recapRes.ok).toBe(true);
    if (recapRes.ok) {
      expect(recapRes.recap.totalRsvps).toBe(2);
      expect(recapRes.recap.optedInCount).toBe(1);
      expect(recapRes.recap.optedInLeads).toHaveLength(1);
      expect(recapRes.recap.optedInLeads[0]?.workEmail).toBe("bob.eng@devtools.example");
      expect(JSON.stringify(recapRes.recap)).not.toContain("private.alice@company.example");
    }

    // 2e. All-ages minor-accessible event blocks sponsor lead-share even for adult attendees
    const minorCohort = engine.createCohortCard({
      city: "nyc",
      category: "SponsorAllAgesSafe",
      venueTier: "VenueAllAges",
      cohortSize: 30,
      hasMinorAttendees: true,
      allowMinorAllAgesVenue: true,
      summary: "30 community hackathon attendees in Brooklyn",
    });
    expect(minorCohort.ok).toBe(true);
    if (minorCohort.ok) {
      const minorDeal = engine.proposeDeal({
        cohortId: minorCohort.cohort.cohortId,
        sponsorName: "Civic Library Foundation",
        eventName: "All-Ages Community Workshop",
        escrowCents: 60_000,
        pitchText: "Community workshop sponsorship.",
      });
      expect(minorDeal.ok).toBe(true);
      if (minorDeal.ok) {
        expect(
          engine.activateDeal(minorDeal.deal.dealId, {
            contractSigned: true,
            coiVerified: true,
            coiExpiresAtMs: clock.now() + 30 * DAY,
          }).ok,
        ).toBe(true);
        const blockedLead = engine.recordAttendeeLeadShare({
          dealId: minorDeal.deal.dealId,
          attendeeId: "att_adult_at_minor_event",
          attendeeAge: 34,
          workEmail: "mentor@org.example",
          attendeeLeadShareOptIn: true,
        });
        expect(blockedLead.ok).toBe(false);
        if (!blockedLead.ok) expect(blockedLead.code).toBe("MINOR_LEAD_SHARE_PROHIBITED");
      }
    }

    // 3. Verify fulfillment & settle -> direct Stripe invoice + 42% event COGS booked into TreasuryEngine
    expect(
      engine.verifyFulfillment(dealRes.deal.dealId, {
        attendanceCount: 30,
        mediaHashes: ["sha256:soho_reception_01"],
        disclosureConfirmed: true,
      }).ok,
    ).toBe(true);

    const settled = engine.settleDeal(dealRes.deal.dealId, {
      stripeInvoiceId: "in_1SponsorshipTest1688",
      activeMau: 25_000,
    });
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;

    expect(settled.settledCents).toBe(250_000);
    expect(settled.directEventCogsCents).toBe(105_000); // exact 42% of 250,000
    expect(settled.stripeInvoiceId).toBe("in_1SponsorshipTest1688");
    expect(settled.treasuryBooking).toBeDefined();
    expect(settled.treasuryBooking?.netMarginCents).toBe(145_000);

    // Double-entry ledger verification in TreasuryEngine
    const trState = treasury.getState();
    expect(trState.cashCents).toBe(145_000);
    expect(trState.mauCount).toBe(25_000);
    expect(treasury.getSponsorshipBookings()).toHaveLength(1);
    expect(treasury.getSponsorshipBookings()[0]?.settledCents).toBe(250_000);
    expect(treasury.getSponsorshipBookings()[0]?.directEventCogsCents).toBe(105_000);

    const ledger = treasury.getLedgerEntries();
    const revEntry = ledger.find((e) => e.creditAccount === "sponsorship_stripe_invoice_revenue");
    const cogsEntry = ledger.find((e) => e.debitAccount === "sponsorship_event_cogs_42pct");
    expect(revEntry).toBeDefined();
    expect(revEntry?.debitAccount).toBe("pbc_operating_cash");
    expect(revEntry?.amountCents).toBe(250_000);
    expect(revEntry?.memo).toContain("in_1SponsorshipTest1688");
    expect(cogsEntry).toBeDefined();
    expect(cogsEntry?.creditAccount).toBe("pbc_operating_cash");
    expect(cogsEntry?.amountCents).toBe(105_000);
    expect(cogsEntry?.balanceAfterCents).toBe(145_000);

    // Replay protection: re-booking the same Stripe invoice must fail closed
    const dupBooking = treasury.bookSponsorshipSettlement({
      dealId: "deal_replay",
      sponsorName: "Vesper Spirits Co.",
      eventName: "SoHo Builders Reception",
      stripeInvoiceId: "in_1SponsorshipTest1688",
      settledCents: 250_000,
      directEventCogsCents: 105_000,
    });
    expect(dupBooking.ok).toBe(false);
    if (!dupBooking.ok) expect(dupBooking.code).toBe("DUPLICATE_SPONSORSHIP_INVOICE");

    expect(engine.verifyInvariants()).toBe(true);
    expect(treasury.verifyInvariants()).toBe(true);
  });

  it("F67 DemandExchangeEngine: 10% permanent organic holdout, bid-blind Stage 1, multi-offer tracking, and auto-quarantine", () => {
    const clock = new SimClock(START_MS);
    const engine = new DemandExchangeEngine({ clock, rng: new Rng("dex-seed-42") });
    engine.registerMerchant("m_cafe", "Bleecker Roasters");

    expect(engine.isStage1BidBlind(85, 0, 50_000)).toBe(true);
    expect(engine.isStage1BidBlind(77, 0, 50_000)).toBe(true);

    // Bucket 4 (< 10) enters 10% holdout cohort -> Stage 2 commercial delivery MUST fail; organic-only routing succeeds
    const holdoutAdm = engine.admitStage1({
      merchantId: "m_cafe",
      memberId: "mem_hold",
      memberAge: 28,
      expectedUtility: 88,
      holdoutBucket: 4,
      offerSummary: "Complimentary pour-over tasting",
    });
    expect(holdoutAdm.ok).toBe(true);
    if (!holdoutAdm.ok) return;
    expect(holdoutAdm.offer.holdoutCohort).toBe(true);

    const blockedStage2 = engine.deliverOffer({
      offerId: holdoutAdm.offer.offerId,
      merchantId: "m_cafe",
      memberId: "mem_hold",
      memberAge: 28,
      bidCents: 300,
      conciergeText: "Your neighborhood cafe is hosting a tasting.",
    });
    expect(blockedStage2.ok).toBe(false);
    if (!blockedStage2.ok) expect(blockedStage2.code).toBe("HOLDOUT_COHORT_BLOCKED");

    const routed = engine.routeHoldoutOrganicOnly(holdoutAdm.offer.offerId);
    expect(routed.ok).toBe(true);
    expect(engine.getMerchant("m_cafe")?.state.holdoutDeliveries).toBe(0);
    expect(engine.getMerchant("m_cafe")?.state.holdoutSkippedCount).toBe(1);

    // Multi-offer concurrent tracking for same merchant (2 non-holdout offers active simultaneously!)
    const o1 = engine.admitStage1({
      merchantId: "m_cafe",
      memberId: "mem_a",
      memberAge: 27,
      expectedUtility: 84,
      holdoutBucket: 25,
    });
    const o2 = engine.admitStage1({
      merchantId: "m_cafe",
      memberId: "mem_b",
      memberAge: 31,
      expectedUtility: 90,
      holdoutBucket: 65,
    });
    expect(o1.ok && o2.ok).toBe(true);
    if (!o1.ok || !o2.ok) return;
    expect(engine.getMerchant("m_cafe")?.activeOfferIds.length).toBe(2);

    expect(
      engine.deliverOffer({
        offerId: o1.offer.offerId,
        merchantId: "m_cafe",
        memberId: "mem_a",
        memberAge: 27,
        bidCents: 400,
        conciergeText: "Neighborhood espresso flight this Friday.",
      }).ok,
    ).toBe(true);
    expect(
      engine.deliverOffer({
        offerId: o2.offer.offerId,
        merchantId: "m_cafe",
        memberId: "mem_b",
        memberAge: 31,
        bidCents: 450,
        conciergeText: "Single-origin tasting on Saturday morning.",
      }).ok,
    ).toBe(true);

    // Record poor outcome + dispute -> auto-quarantines merchant
    const out1 = engine.recordOutcome({
      offerId: o1.offer.offerId,
      merchantId: "m_cafe",
      satisfied: false,
      disputed: true,
      simPct: 84,
      actualPct: 50,
    });
    expect(out1.ok).toBe(true);
    if (out1.ok) {
      expect(out1.quarantined).toBe(true);
      expect(out1.calibrationDriftPct).toBe(34);
    }

    // Subsequent admission blocked because merchant is quarantined
    const afterQuarantine = engine.admitStage1({
      merchantId: "m_cafe",
      memberId: "mem_c",
      memberAge: 29,
      expectedUtility: 95,
      holdoutBucket: 40,
    });
    expect(afterQuarantine.ok).toBe(false);
    if (!afterQuarantine.ok) expect(afterQuarantine.code).toBe("MERCHANT_QUARANTINED");
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("F67b DemandExchangeEngine: delivering or recording an offer through another merchant must be rejected", () => {
    const clock = new SimClock(START_MS);
    const engine = new DemandExchangeEngine({ clock, rng: new Rng("dex-seed-43") });
    engine.registerMerchant("m_a", "Merchant A");
    engine.registerMerchant("m_b", "Merchant B");

    const adm = engine.admitStage1({
      merchantId: "m_a",
      memberId: "mem_a",
      memberAge: 30,
      expectedUtility: 90,
      holdoutBucket: 25,
    });
    expect(adm.ok).toBe(true);
    if (!adm.ok) return;
    const offerId = adm.offer.offerId;

    const foreignDeliver = engine.deliverOffer({
      offerId,
      merchantId: "m_b",
      memberId: "mem_a",
      memberAge: 30,
      bidCents: 5000,
      conciergeText: "Tasting this Friday.",
    });
    expect(foreignDeliver.ok).toBe(false);
    if (!foreignDeliver.ok) expect(foreignDeliver.code).toBe("OFFER_MERCHANT_MISMATCH");
    expect(engine.getMerchant("m_a")?.totalBidsClearedCents).toBe(0);
    expect(engine.getMerchant("m_b")?.totalBidsClearedCents).toBe(0);
    expect(engine.getOffer(offerId)?.status).toBe("stage1_admitted");
    expect(engine.getMerchant("m_a")?.state.stage).toBe("OfferStage1Passed");
    expect(engine.verifyInvariants()).toBe(true);

    const ownDeliver = engine.deliverOffer({
      offerId,
      merchantId: "m_a",
      memberId: "mem_a",
      memberAge: 30,
      bidCents: 400,
      conciergeText: "Tasting this Friday.",
    });
    expect(ownDeliver.ok).toBe(true);
    if (ownDeliver.ok) expect(ownDeliver.clearedBidCents).toBe(400);
    expect(engine.getMerchant("m_a")?.totalBidsClearedCents).toBe(400);
    expect(engine.getMerchant("m_b")?.totalBidsClearedCents).toBe(0);

    const foreignOutcome = engine.recordOutcome({
      offerId,
      merchantId: "m_b",
      satisfied: true,
      disputed: false,
      simPct: 90,
      actualPct: 88,
    });
    expect(foreignOutcome.ok).toBe(false);
    if (!foreignOutcome.ok) expect(foreignOutcome.code).toBe("OFFER_MERCHANT_MISMATCH");
    expect(engine.getMerchant("m_a")?.calibrationSamples.length).toBe(0);
    expect(engine.getMerchant("m_b")?.calibrationSamples.length).toBe(0);
    expect(engine.getOffer(offerId)?.status).toBe("delivered");

    const ownOutcome = engine.recordOutcome({
      offerId,
      merchantId: "m_a",
      satisfied: true,
      disputed: false,
      simPct: 90,
      actualPct: 88,
    });
    expect(ownOutcome.ok).toBe(true);
    expect(engine.getMerchant("m_a")?.calibrationSamples.length).toBe(1);
    expect(engine.getMerchant("m_b")?.calibrationSamples.length).toBe(0);
    expect(engine.getOffer(offerId)?.status).toBe("outcome_recorded");
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("F67 binds a commercial offer to its merchant, adult recipient and permanent bucket", () => {
    const engine = new DemandExchangeEngine({ clock: new SimClock(START_MS) });
    engine.registerMerchant("A", "Café");
    engine.registerMerchant("B", "Climbing");
    const offer = { merchantId: "A", memberId: "a", memberAge: 28, expectedUtility: 88 };
    expect.soft(engine.admitStage1({ ...offer, memberId: "minor", memberAge: 16, ageEvidence: { statedAge: 28 } }).ok).toBe(false);
    expect.soft(engine.admitStage1({ ...offer, ageEvidence: { personId: "other" } }).ok).toBe(false);
    expect(engine.admitStage1({ ...offer, memberId: "hold", holdoutBucket: 4, autoRouteHoldout: true }).ok).toBe(true);
    const held = engine.admitStage1({ ...offer, merchantId: "B", memberId: "hold", holdoutBucket: 50, autoRouteHoldout: true });
    expect.soft(held.ok && held.routedHoldoutOrganic).toBe(true);
    expect(engine.admitStage1({ ...offer, offerId: "slot", holdoutBucket: 60 }).ok).toBe(true);
    const delivery = { offerId: "slot", merchantId: "A", memberId: "a", memberAge: 28, bidCents: 400, conciergeText: "Optional coffee." };
    expect.soft(engine.deliverOffer({ ...delivery, offerId: "unknown" }).ok).toBe(false);
    expect.soft(engine.deliverOffer({ ...delivery, merchantId: "B" }).ok).toBe(false);
    expect.soft(engine.deliverOffer({ ...delivery, memberId: "hold" }).ok).toBe(false);
    expect.soft(engine.getMerchant("B")?.totalBidsClearedCents).toBe(0);
    expect.soft(engine.getMerchant("A")?.totalBidsClearedCents).toBe(0);
    expect(engine.deliverOffer(delivery).ok).toBe(true);
    const outcome = { merchantId: "A", offerId: "slot", satisfied: false, disputed: true, simPct: 77, actualPct: 10 };
    expect(engine.recordOutcome({ ...outcome, merchantId: "B" }).ok).toBe(false);
    expect(engine.recordOutcome(outcome)).toMatchObject({ ok: true, quarantined: true });
    expect(engine.getMerchant("B")?.state.merchantStatus).toBe("MerchantActive");
  });

  it("F68 ComputePoolEngine: minimal-crypto tiers, deterministic PoW HMAC digest, zero hash leak, and no retry after reject", () => {
    const clock = new SimClock(START_MS);
    const engine = new ComputePoolEngine({ clock, rng: new Rng("cmp-seed") });

    for (const tier of ["WebGPU", "BYOKLocal", "CloudGPU", "VerifiedBounty"] as const) {
      const assigned = engine.assignBatch({
        contributorId: `contrib_${tier}`,
        contributorAge: 28,
        tier,
        modelName: "qwen3-32b-open",
        tokensProcessed: 15_000,
        hasMemberPii: false,
        hasMinorData: false,
        rewardCents: 250,
      });
      expect(assigned.ok).toBe(true);
      if (!assigned.ok) continue;

      const pow = computeProofOfWorkDigest({
        batchId: assigned.batch.batchId,
        contributorId: assigned.batch.contributorId,
        modelName: assigned.batch.modelName,
        tokensProcessed: assigned.batch.tokensProcessed,
        challengeNonce: assigned.batch.challengeNonce,
        activationCommitment: assigned.batch.activationCommitment,
      });
      expect(engine.verifyBatch(assigned.batch.batchId, { toplocHash: pow }).ok).toBe(true);
      const paid = engine.payBatch(assigned.batch.batchId);
      expect(paid.ok).toBe(true);
      expect(engine.assignBatch({
        batchId: assigned.batch.batchId,
        contributorId: "different",
        contributorAge: 28,
        tier,
        hasMemberPii: false,
        hasMinorData: false,
        rewardCents: 250,
      }).ok).toBe(false);
      expect(engine.getBatch(assigned.batch.batchId)?.state.phase).toBe("BatchPaid");
      if (paid.ok) expect(paid.payout.currency).toBe("USD");
    }

    // Bad PoW digest permanently rejects batch without leaking expected hash
    const badAssign = engine.assignBatch({
      contributorId: "contrib_cheater",
      contributorAge: 30,
      tier: "CloudGPU",
      hasMemberPii: false,
      hasMinorData: false,
      rewardCents: 500,
    });
    expect(badAssign.ok).toBe(true);
    if (!badAssign.ok) return;

    const failed = engine.verifyBatch(badAssign.batch.batchId, { toplocHash: "deadbeef" });
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.code).toBe("TOPLOC_VERIFICATION_FAILED");
      expect(failed.reason).not.toContain(badAssign.batch.expectedToplocHash);
    }

    // Retrying with the true hash MUST be blocked
    const retry = engine.verifyBatch(badAssign.batch.batchId, {
      toplocHash: badAssign.batch.expectedToplocHash,
    });
    expect(retry.ok).toBe(false);
    if (!retry.ok) expect(retry.code).toBe("BATCH_REJECTED");
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("F69 MissionsEngine: Tier4Sustained (vestD30), injected PhoneCarrierChecker, stateful Bandit, and Clock UTC-day rollover", () => {
    const clock = new SimClock(START_MS);
    const carrierChecker: PhoneCarrierChecker = {
      checkLine(phoneNumber, hintedLineType, explicitIsVoip) {
        const isVoip = explicitIsVoip === true || hintedLineType === "voip" || phoneNumber === "+18005550199";
        return { lineType: isVoip ? "voip" : "mobile", isVoip, carrier: isVoip ? "TwilioVoIP" : "AT&T" };
      },
    };
    const engine = new MissionsEngine({
      clock,
      rng: new Rng("msn-seed"),
      carrierChecker,
      dailyBoostCapCents: 5_000,
    });

    const camp = engine.createCampaign({
      title: "Verified Neighborhood Salon Intro",
      city: "nyc",
      tier1PayoutCents: 0,
      tier2D7Cents: 400,
      tier3D14Cents: 600,
      tier4D30Cents: 1_000,
      microBoostCapCents: 4_000,
    });
    expect(camp.ok).toBe(true);
    if (!camp.ok) return;

    // Carrier checker rejects VoIP
    const voipRes = engine.submitProof({
      campaignId: camp.campaign.campaignId,
      promoterId: "promo_voip",
      promoterAge: 25,
      phoneNumber: "+18005550199",
      ftcDisclosed: true,
      sentimentConditioned: false,
      qrCode: "QR-VOIP",
      nonce: "N-VOIP",
      mediaHash: "M-VOIP",
    });
    expect(voipRes.ok).toBe(false);
    if (!voipRes.ok) expect(voipRes.code).toBe("VOIP_PHONE_REJECTED");

    // Valid proof vests D7 -> D14 -> D30 (Tier4Sustained in Quint!) and pays campaign total (2_000c)
    const prf = engine.submitProof({
      campaignId: camp.campaign.campaignId,
      promoterId: "promo_1",
      promoterAge: 26,
      phoneNumber: "+12125550144",
      ftcDisclosed: true,
      sentimentConditioned: false,
      qrCode: "QR-OK-1",
      nonce: "N-OK-1",
      mediaHash: "M-OK-1",
    });
    expect(prf.ok).toBe(true);
    if (!prf.ok) return;
    expect(prf.proof.state.tier1CashCents).toBe(0);

    clock.advance(30 * DAY);
    const vested = engine.vestProof(prf.proof.proofId, { retainedActive: true });
    expect(vested.ok).toBe(true);
    if (vested.ok) {
      expect(vested.tier).toBe("Tier4Sustained");
      expect(vested.proof.state.phase).toBe("MissionVestedD30");
    }

    const paid = engine.releasePayout(prf.proof.proofId);
    expect(paid.ok).toBe(true);
    if (paid.ok) expect(paid.paidCents).toBe(2_000);

    const second = engine.submitProof({
      campaignId: camp.campaign.campaignId,
      promoterId: "promo_1",
      promoterAge: 26,
      phoneLineType: "mobile",
      ftcDisclosed: true,
      sentimentConditioned: false,
      qrCode: "QR-OK-2",
      nonce: "N-OK-2",
      mediaHash: "M-OK-2",
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect.soft(engine.vestProof(prf.proof.proofId, { retainedActive: true }).ok).toBe(false);
    expect.soft(engine.releasePayout(prf.proof.proofId).ok).toBe(false);
    expect.soft(engine.revokeProof(prf.proof.proofId).ok).toBe(false);
    expect(engine.getProof(second.proof.proofId)?.state.phase).toBe("MissionProofSubmitted");
    clock.advance(7 * DAY);
    expect(engine.vestProof(second.proof.proofId, { retainedActive: true }).ok).toBe(true);
    expect(engine.releasePayout(second.proof.proofId)).toMatchObject({ ok: true, paidCents: 2_000 });
    expect(engine.getPromoterState("promo_1").lifetimePaidCents).toBe(4_000);

    // Stateful Bandit tracking + Clock UTC-day rollover resets daily boost cap
    engine.recordBanditOutcome("arm_high", { success: true });
    engine.recordBanditOutcome("arm_low", { success: false });
    expect(engine.selectBanditArm([{ armId: "arm_high" }, { armId: "arm_low" }], 0)).toBe("arm_high");

    expect(engine.recordMicroBoost({ campaignId: camp.campaign.campaignId, armId: "arm_high", amountCents: 3_000 }).ok).toBe(true);
    expect(engine.recordMicroBoost({ campaignId: "other_camp", armId: "arm_high", amountCents: 2_000 }).ok).toBe(true);
    // Daily cap (5_000) reached
    expect(engine.recordMicroBoost({ campaignId: "third_camp", armId: "arm_high", amountCents: 500 }).ok).toBe(false);
    // Advance Clock by 1 day -> daily cap resets cleanly!
    clock.advance(1 * DAY);
    const nextDay = engine.recordMicroBoost({ campaignId: "third_camp", armId: "arm_high", amountCents: 1_000 });
    expect(nextDay.ok).toBe(true);
    if (nextDay.ok) expect(nextDay.dailyBoostSpentCents).toBe(1_000);
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("F69c MissionsEngine: creating a campaign carries over micro-boost spend recorded before it existed", () => {
    const clock = new SimClock(START_MS);
    const engine = new MissionsEngine({ clock, rng: new Rng("msn-carryover") });

    expect(engine.recordMicroBoost({ campaignId: "msn_late", armId: "arm_high", amountCents: 5_000 }).ok).toBe(true);
    const created = engine.createCampaign({
      campaignId: "msn_late",
      title: "Late Registered Mission",
      city: "nyc",
      tier1PayoutCents: 0,
      microBoostCapCents: 5_000,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.campaign.boostSpentCents).toBe(5_000);
    expect(engine.recordMicroBoost({ campaignId: "msn_late", armId: "arm_high", amountCents: 1 }).ok).toBe(false);
    expect(engine.getBoostStats().totalBoostSpentCents).toBe(5_000);
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("F70 VideoOutreachEngine: disclosure validation, pre-buffer recordingBufferActive, accredited 506(c), and budget cap", () => {
    const clock = new SimClock(START_MS);
    const engine = new VideoOutreachEngine({ clock });

    const ok506c = engine.scheduleCall({
      provider: "livekit",
      counterpartyName: "Beacon Seed Partners",
      counterpartyId: "cp_beacon",
      kind: "OutreachInvestor506c",
      relationship: "ColdContact",
      accreditedVerified: true,
      recipientAge: 38,
      isB2BContact: true,
      hasExplicitOptIn: true,
      onSuppressionList: false,
    });
    expect(ok506c.ok).toBe(true);
    if (!ok506c.ok) return;

    // Invalid/empty disclosure rejected
    expect(engine.deliverDisclosure(ok506c.call.callId, "Hello there!").ok).toBe(false);
    expect(engine.deliverDisclosure(ok506c.call.callId, DEFAULT_AI_DISCLOSURE_TEXT).ok).toBe(true);
    expect(engine.connectCall(ok506c.call.callId, 200).ok).toBe(true);
    expect(engine.getCall(ok506c.call.callId)?.state.recordingBufferActive).toBe(false);

    // Pre-buffer 2-party recording gate
    expect(engine.startRecording(ok506c.call.callId, { hostConsented: true, recipientConsented: false }).ok).toBe(false);
    const rec = engine.startRecording(ok506c.call.callId, { hostConsented: true, recipientConsented: true });
    expect(rec.ok).toBe(true);
    if (rec.ok) expect(rec.call.state.recordingBufferActive).toBe(true);

    expect(engine.meterCost(ok506c.call.callId, 2_400).ok).toBe(false); // 200 + 2400 > 2500 cap
    expect(engine.meterCost(ok506c.call.callId, 300).ok).toBe(true);
    expect(engine.endCall(ok506c.call.callId).ok).toBe(true);
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("F70 halts simultaneous and pending sessions for the opted-out contact only", () => {
    const engine = new VideoOutreachEngine({ clock: new SimClock(START_MS) });
    for (const callId of ["a", "b", "pending", "other"]) {
      expect(engine.scheduleCall({
        callId, counterpartyName: callId, counterpartyId: callId === "other" ? "unrelated" : "same",
        kind: "OutreachInvestor506c", relationship: "ColdContact", accreditedVerified: true,
        recipientAge: 30, isB2BContact: true, hasExplicitOptIn: true, onSuppressionList: false,
      }).ok).toBe(true);
      if (callId === "pending") continue;
      expect(engine.deliverDisclosure(callId).ok).toBe(true);
      expect(engine.connectCall(callId).ok).toBe(true);
      expect(engine.startRecording(callId, { hostConsented: true, recipientConsented: true }).ok).toBe(true);
    }
    expect(engine.haltOnOptOut("a").ok).toBe(true);
    expect(engine.getCall("b")?.state).toMatchObject({ phase: "CallHalted", recordingBufferActive: false });
    expect(engine.deliverDisclosure("pending").ok).toBe(false);
    expect(engine.getCall("other")?.state.recordingBufferActive).toBe(true);
  });

  it("F71 SelfEvolutionEngine: classifies all 6 protected categories as Tier2Protected, requires 4 gates, and measures honest Clock rollback latency", () => {
    const clock = new SimClock(START_MS);
    const engine = new SelfEvolutionEngine({ clock });

    const cases: Array<[string, string]> = [
      ["packages/core/src/policy.ts", "AgePolicy"],
      ["packages/core/src/guard.ts", "ConsentOrLeak"],
      ["packages/platform/src/billing.ts", "BillingOrTreasury"],
      ["spec/corpSelfEvolution.md", "SelfEvolutionSpec"],
      [".github/workflows/ci.yml", "CiOrLockfile"],
      ["prompts/review-judge.txt", "PromptOrWeights"],
    ];
    for (const [filePath, expectedClass] of cases) {
      const cls = classifyAffectedPaths([filePath]);
      expect(cls.pathClass).toBe(expectedClass);
      expect(cls.tier).toBe("Tier2Protected");
    }

    // Honest unclamped Clock rollback latency measurement (5 minutes > 2 min SLA -> reports true 300_000ms!)
    const p1 = engine.clusterDemand({
      topic: "ics_calendar_summary",
      summary: "Improve meetup calendar invite notes.",
      clusterSize: 28,
      changedPaths: ["packages/core/src/ics.ts"],
    });
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;
    expect(
      engine.approveHumanScope(p1.proposal.proposalId, {
        threatModelComplete: true,
        alternativeDesigns: ["ics_notes_minimal", "ics_notes_template"],
        ceoCtoApprover: "ceo_cto_steward",
        complianceApprover: "compliance_steward",
        priorHalfYearCount: 0,
      }).ok,
    ).toBe(true);
    expect(engine.synthesizeSpecPatch(p1.proposal.proposalId, "Format location line").ok).toBe(true);

    // Missing Dafny gate blocks transition
    expect(
      engine.verifyGates(p1.proposal.proposalId, {
        quintPassed: true,
        dafnyPassed: false,
        simPassed: true,
        securityPassed: true,
      }).ok,
    ).toBe(false);

    expect(
      engine.verifyGates(p1.proposal.proposalId, {
        quintPassed: true,
        dafnyPassed: true,
        simPassed: true,
        securityPassed: true,
      }).ok,
    ).toBe(true);
    expect(engine.deployCanary(p1.proposal.proposalId).ok).toBe(true);

    // 3-window hysteresis (#1686): single transient 429 / error spike MUST NOT flap/rollback
    clock.advance(20_000);
    const transient1 = engine.advanceCanary(p1.proposal.proposalId, { errorRate: 0.09, invariantViolations: 0, http429Rate: 0.25 });
    expect(transient1.ok).toBe(true);
    if (transient1.ok) {
      expect(transient1.rolledBack).toBe(false);
      expect(transient1.proposal.state.phase).toBe("EvoCanaryRunning");
      expect(transient1.proposal.state.breachStreak).toBe(1);
    }

    // Healthy window resets breachStreak to 0 without rollback
    clock.advance(20_000);
    const recovered = engine.advanceCanary(p1.proposal.proposalId, { errorRate: 0.001, invariantViolations: 0, soakComplete: false });
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      expect(recovered.rolledBack).toBe(false);
      expect(recovered.proposal.state.breachStreak).toBe(0);
    }

    // 3 consecutive breach windows roll back with honest unclamped Clock latency (5 minutes > 2 min SLA -> reports true 300_000ms!)
    const b1 = engine.advanceCanary(p1.proposal.proposalId, { errorRate: 0.09, invariantViolations: 0 });
    expect(b1.ok && !b1.rolledBack).toBe(true);
    clock.advance(2 * MINUTE);
    const b2 = engine.advanceCanary(p1.proposal.proposalId, { errorRate: 0.09, invariantViolations: 0 });
    expect(b2.ok && !b2.rolledBack).toBe(true);
    clock.advance(3 * MINUTE);
    const rb = engine.advanceCanary(p1.proposal.proposalId, { errorRate: 0.09, invariantViolations: 0 });
    expect(rb.ok).toBe(true);
    if (rb.ok) {
      expect(rb.rolledBack).toBe(true);
      expect(rb.proposal.state.phase).toBe("EvoRolledBack");
      expect(rb.proposal.rollbackLatencyMs).toBe(5 * MINUTE);
      expect(rb.proposal.rollbackLatencyMs).toBeGreaterThan(MAX_ROLLBACK_LATENCY_MS);
      expect(rb.proposal.rollbackSlaMet).toBe(false);
    }
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("F72 erases only registered keys of the requested member, including an unused key", async () => {
    const corp = new AutonomousCorporation({ clock: new SimClock(START_MS) });
    const engine = corp.modelFlywheel;
    expect((await engine.registerAdultKey("owner_a", 31, "owner_b")).ok).toBe(true);
    expect((await engine.registerAdultKey("owner_b", 27, "unused")).ok).toBe(true);
    const pendingKey = engine.registerAdultKey("owner_c", 30, "late");
    corp.ageAuthority.flagMinorSignal("owner_c");
    expect((await pendingKey).ok).toBe(false);
    const bridge = createPlatformErasureBridge(corp);
    const receipt = await bridge.erasePerson("owner_b");
    expect(receipt.shreddedKeyIds).toEqual(["unused"]);
    expect(engine.getKey("owner_b")?.status).toBe("KeyActive");
    expect(engine.getKey("unused")?.status).toBe("KeyErasureShredded");
  });

  it("F72 ModelFlywheelEngine: real AES-256-GCM TrajectoryKeyRing, calibrated Laplace DP noise, and strict >60,000 MAU crossover", async () => {
    const clock = new SimClock(START_MS);
    const engine = new ModelFlywheelEngine({ clock, rng: new Rng("fw-seed") });

    const makeSpan = (personId: string, traceId: string): TrajectorySpan => ({
      schemaVersion: 1,
      traceId,
      spanId: `${traceId}_sp`,
      app: "ntwrk",
      city: "nyc",
      kind: "turn",
      name: "coordination_outcome",
      startedAt: clock.now(),
      durationMs: 320,
      personId,
      isMinor: false,
      status: "ok",
    });

    const ing1 = await engine.ingestTrajectorySpan({
      span: makeSpan("adult_a", "t1"),
      memberAge: 29,
      explicitOptIn: true,
      sourceKind: "OptInFirstPartyAdult",
      keyId: "key_a",
    });
    const ing2 = await engine.ingestTrajectorySpan({
      span: makeSpan("adult_b", "t2"),
      memberAge: 33,
      explicitOptIn: true,
      sourceKind: "OptInFirstPartyAdult",
      keyId: "key_b",
    });
    expect(ing1.ok && ing2.ok).toBe(true);
    if (!ing1.ok || !ing2.ok) return;

    const selected = engine.exportDpSynthetic({ epsilon: 0.2, sourceKind: "SyntheticDpCleanRoom", keyIds: ["key_b"] });
    expect.soft(selected.ok && selected.exportRecord.includedRecordCount).toBe(1);
    expect(engine.exportDpSynthetic({ epsilon: 0.1, sourceKind: "SyntheticDpCleanRoom", keyIds: ["key_b", "unknown"] }).ok).toBe(false);
    expect.soft(engine.exportDpSynthetic({ epsilon: 0.1, sourceKind: "SyntheticDpCleanRoom", keyIds: [] }).ok).toBe(false);
    expect.soft(engine.getState().dpEpsilonSpentScaled).toBe(20);
    expect.soft((await engine.registerAdultKey("adult_b", 33, "key_a")).ok).toBe(false);
    const mixed = await engine.ingestTrajectorySpan({
      span: makeSpan("adult_b", "foreign"),
      memberAge: 33,
      explicitOptIn: true,
      sourceKind: "OptInFirstPartyAdult",
      keyId: "key_a",
    });
    expect.soft(mixed.ok).toBe(false);

    // Real AES-256-GCM decrypt works before shredding
    const decrypted = await engine.decryptRecord(ing1.record.recordId);
    expect(decrypted?.traceId).toBe("t1");
    expect(engine.getState().activeAdultRecords).toBe(2);
    const pendingRead = engine.decryptRecord(ing1.record.recordId);
    const held = await engine.ingestTrajectorySpan({
      span: { ...makeSpan("adult_a", "t_minor"), isMinor: true },
      memberAge: 16,
      explicitOptIn: true,
      sourceKind: "OptInFirstPartyAdult",
    });
    expect(held.ok).toBe(false);
    expect.soft(await pendingRead).toBeUndefined();
    expect.soft(await engine.decryptRecord(ing1.record.recordId)).toBeUndefined();
    expect.soft(engine.listRecords().map(r => r.traceId)).toEqual(["t2"]);
    expect.soft(engine.activeContributorCount()).toBe(1);
    expect.soft(engine.getState().activeAdultRecords).toBe(1);
    expect.soft(engine.exportDpSynthetic({ epsilon: 0.1, sourceKind: "SyntheticDpCleanRoom", keyIds: ["key_a"] }).ok).toBe(false);
    expect.soft(engine.getState().dpEpsilonSpentScaled).toBe(20);

    // Shred key_a -> destroys real DEK, decrements activeAdultRecords cleanly to 1 (NO fake memberAge:25 loop!)
    const shredded = await engine.shredKey("key_a");
    expect(shredded.ok).toBe(true);
    expect(engine.getState().activeAdultRecords).toBe(1);
    expect(engine.getState().keyErasureShredCount).toBe(1);
    expect(await engine.decryptRecord(ing1.record.recordId)).toBeUndefined();
    expect((await engine.decryptRecord(ing2.record.recordId))?.traceId).toBe("t2");

    // Calibrated Laplace DP export
    const exp = engine.exportDpSynthetic({ epsilon: 0.8, sourceKind: "SyntheticDpCleanRoom" });
    expect(exp.ok).toBe(true);
    if (exp.ok) {
      expect(exp.exportRecord.minorRecordCount).toBe(0);
      expect(exp.exportRecord.privateDmRecordCount).toBe(0);
      expect(exp.exportRecord.aggregates.laplaceScale).toBeCloseTo(2.5, 3);
      expect(Object.keys(exp.exportRecord.aggregates.noisyByApp).sort()).toEqual(["friends", "marketing", "ntwrk", "peon", "shared", "slop"]);
      expect(exp.exportRecord.aggregates.noisyRecordCount).toBeCloseTo(
        Object.values(exp.exportRecord.aggregates.noisyByApp).reduce((sum, count) => sum + count, 0));
      expect(typeof exp.exportRecord.aggregates.noisyRecordCount).toBe("number");
    }

    // Strict > 60,000 MAU AND >= $25,000/mo API spend crossover & permanent frontier lock for minor review judge
    expect(
      engine.updateRouting({
        mauCount: 60_000,
        monthlyApiSpendCents: 2_500_000,
        targetGeneralRoute: "SelfHostedOpenRoute",
      }).ok,
    ).toBe(false);
    expect(
      engine.updateRouting({
        mauCount: 60_001,
        monthlyApiSpendCents: 2_499_999,
        targetGeneralRoute: "SelfHostedOpenRoute",
      }).ok,
    ).toBe(false);
    expect(
      engine.updateRouting({
        mauCount: 60_001,
        monthlyApiSpendCents: 2_500_000,
        targetGeneralRoute: "SelfHostedOpenRoute",
      }).ok,
    ).toBe(true);
    expect(
      engine.updateRouting({
        mauCount: 100_000,
        monthlyApiSpendCents: 4_000_000,
        targetGeneralRoute: "SelfHostedOpenRoute",
        targetMinorJudgeRoute: "SelfHostedOpenRoute",
      }).ok,
    ).toBe(false);
    expect(engine.routeInference("GeneralAssistantTask")).toBe("SelfHostedOpenRoute");
    expect(engine.routeInference("MinorSafetyReviewJudge")).toBe("FrontierApiRoute");
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("F72 ModelFlywheelEngine: ingesting a span under another member's key id is rejected, so shredding that key cannot purge the wrong member's records", async () => {
    const clock = new SimClock(START_MS);
    const engine = new ModelFlywheelEngine({ clock, rng: new Rng("fw-key-mismatch") });

    const keyA = await engine.registerAdultKey("adult_a", 29, "key_a");
    expect(keyA.ok).toBe(true);
    const keyB = await engine.registerAdultKey("adult_b", 33, "key_b");
    expect(keyB.ok).toBe(true);

    const makeSpan = (personId: string, traceId: string): TrajectorySpan => ({
      schemaVersion: 1,
      traceId,
      spanId: `sp_${traceId}`,
      app: "ntwrk",
      city: "nyc",
      kind: "turn",
      name: "coordination_outcome",
      startedAt: clock.now(),
      durationMs: 120,
      personId,
      isMinor: false,
      status: "ok",
    });

    const ownIngest = await engine.ingestTrajectorySpan({
      span: makeSpan("adult_b", "t_own"),
      memberAge: 33,
      explicitOptIn: true,
      sourceKind: "OptInFirstPartyAdult",
      keyId: "key_b",
    });
    expect(ownIngest.ok).toBe(true);

    const foreignIngest = await engine.ingestTrajectorySpan({
      span: makeSpan("adult_b", "t_foreign"),
      memberAge: 33,
      explicitOptIn: true,
      sourceKind: "OptInFirstPartyAdult",
      keyId: "key_a",
    });
    expect(foreignIngest.ok).toBe(false);
    if (!foreignIngest.ok) expect(foreignIngest.code).toBe("KEY_MEMBER_MISMATCH");

    expect(engine.listRecords()).toHaveLength(1);
    expect(engine.listRecords()[0]?.traceId).toBe("t_own");

    const shredded = await engine.shredKey("key_a");
    expect(shredded.ok).toBe(true);
    if (!shredded.ok) return;
    expect(shredded.purgedRecords).toBe(0);
    expect(engine.listRecords()).toHaveLength(1);
    expect((await engine.decryptRecord(engine.listRecords()[0]!.recordId))?.traceId).toBe("t_own");
    expect(engine.verifyInvariants()).toBe(true);
  });
});

describe("Autonomous Corporation Package — Multi-Day Deterministic Orchestrator", () => {
  it("runs a parameterized 3-day multi-domain cycle advancing SimClock, persisting to CorpRepository, and replaying deterministically", async () => {
    const buildDays = () => [
      {
        city: "nyc",
        appId: "shared" as const,
        activeMau: 20_000,
        baseRevenueCents: 120_000,
        infraCostCents: 40_000,
        sponsorships: [
          {
            sponsorName: "Northstar Coffee",
            eventName: "NYC Builders Salon",
            category: "SponsorAdultGeneral" as const,
            venueTier: "VenueAdult18" as const,
            cohortSize: 36,
            minMemberAge: 25,
            summary: "36 verified adult builders in NYC",
            escrowCents: 40_000,
            counterOfferCents: 35_000,
            pitchText: "Sponsoring our NYC builders salon with transparent disclosure.",
            attendanceCount: 34,
            mediaHashes: ["sha256_salon_d1"],
            disclosureConfirmed: true,
            coiVerified: true,
            coiExpiresAtMs: START_MS + 90 * DAY,
          },
        ],
        demandOffers: [
          {
            appId: "ntwrk" as const,
            kSize: 32,
            merchantId: "m_1",
            merchantName: "Soho Espresso",
            memberId: "adult_d1_hold",
            memberAge: 27,
            expectedUtility: 88,
            holdoutBucket: 3, // 10% holdout -> organic-only
            bidCents: 500,
            offerSummary: "Complimentary tasting",
            conciergeText: "Espresso tasting tonight.",
            satisfied: true,
            disputed: false,
            simPct: 85,
            actualPct: 84,
          },
          {
            appId: "ntwrk" as const,
            kSize: 32,
            merchantId: "m_1",
            merchantName: "Soho Espresso",
            memberId: "adult_d1_fill",
            memberAge: 31,
            expectedUtility: 89,
            holdoutBucket: 42,
            bidCents: 500,
            offerSummary: "Complimentary tasting",
            conciergeText: "Espresso tasting tonight.",
            satisfied: true,
            disputed: false,
            simPct: 85,
            actualPct: 83,
          },
        ],
        computeBatches: [
          {
            contributorId: "gpu_op_1",
            contributorAge: 30,
            tier: "CloudGPU" as const,
            modelName: "qwen3-32b-open",
            tokensProcessed: 25_000,
            rewardCents: 800,
          },
        ],
        missions: [
          {
            title: "Verified Host Referral",
            promoterId: "host_1",
            promoterAge: 28,
            phoneNumber: "+12125550131",
            qrCode: "QR-D1",
            nonce: "N-D1",
            mediaHash: "M-D1",
            missionRewardCents: 1_500,
            retentionDays: 30,
            retainedActive: true,
            microBoostArmId: "arm_nyc",
            microBoostCents: 300,
          },
        ],
        videoCalls: [
          {
            counterpartyName: "Northstar Partnerships",
            kind: "OutreachSponsor" as const,
            relationship: "PreExistingWarm" as const,
            accreditedVerified: false,
            recipientAge: 34,
            isB2BContact: true,
            hasExplicitOptIn: true,
            initialCostCents: 90,
            meteredDeltaCents: 180,
            twoPartyConsent: true,
            utteranceText: "Thank you for reviewing our anonymous cohort sponsorship card.",
          },
        ],
        evolutions: [
          {
            topic: "ics_timezone_line",
            summary: "Clarify timezone label in ICS invite.",
            clusterSize: 28,
            changedPaths: ["packages/core/src/ics.ts"],
            diffSummary: "Display local timezone abbreviation.",
            gates: { quintPassed: true, dafnyPassed: true, simPassed: true, securityPassed: true },
            canaryErrorRate: 0.001,
            canaryInvariantViolations: 0,
            humanReviewer: "maintainer_alice",
            reviewerAgeEvidence: { personId: "maintainer_alice", birthDate: "1990-05-12" },
          },
        ],
        flywheelSpans: Array.from({ length: 26 }, (_, i) => ({
            span: {
              schemaVersion: 1 as const,
              traceId: `tr_d1_${i}`,
              spanId: `sp_d1_${i}`,
              app: "ntwrk" as const,
              city: "nyc",
              kind: "turn" as const,
              name: "coord_reply",
              startedAt: START_MS,
              durationMs: 210,
              personId: `adult_fw_${i % 25}`,
              isMinor: false,
              status: "ok" as const,
            },
            memberAge: 29,
            explicitOptIn: true,
            sourceKind: "OptInFirstPartyAdult" as const,
          })),
        dpExportEpsilon: 0.4,
        assemblyVotes: [
          {
            proposalId: "asm_2026_q4",
            voterId: "adult_voter_1",
            voterAge: 32,
            tenureDays: 120,
            hasVerifiedIrlOrWork: true,
            delegatedVoteBps: 25,
            choice: "for" as const,
          },
        ],
      },
      {
        city: "nyc",
        appId: "shared" as const,
        activeMau: 45_000,
        baseRevenueCents: 180_000,
        infraCostCents: 60_000,
        treasuryPayouts: [
          {
            recipientId: "host_1",
            recipientAge: 28,
            amountCents: 5_000,
            rail: "StripeConnect" as const,
            isUsResident: true,
            isOssContractor: false,
            explicitOptIn: false,
            memo: "Host payout",
          },
        ],
      },
      {
        city: "nyc",
        appId: "shared" as const,
        activeMau: 65_000, // crosses >60,000 self-host threshold
        baseRevenueCents: 240_000,
        infraCostCents: 75_000,
      },
    ];

    const corpA = new AutonomousCorporation({ clock: new SimClock(START_MS), seed: "multi-day-7" });
    const corpB = new AutonomousCorporation({ clock: new SimClock(START_MS), seed: "multi-day-7" });

    const repA = await corpA.runAutonomousCycle({ cycleId: "q4_run", days: buildDays() });
    const repB = await corpB.runAutonomousCycle({ cycleId: "q4_run", days: buildDays() });

    expect(repA).toEqual(repB);
    expect(repA.dayCount).toBe(3);
    expect(repA.endedAtMs - repA.startedAtMs).toBe(2 * DAY);
    expect(repA.totalSponsorshipSettledCents).toBe(35_000); // counter-offer settled!
    expect(repA.totalDemandHoldoutOrganicCount).toBe(1);
    expect(repA.totalDemandBidClearedCents).toBe(500);
    expect(repA.totalComputePaidCents).toBe(800);
    expect(repA.totalMissionPaidCents).toBe(1_500);
    expect(repA.totalVideoCallSpentCents).toBe(270);
    expect(repA.totalEvolutionsMerged).toBe(1);
    expect(repA.totalFlywheelExports).toBe(1);
    expect(repA.days[0]!.generalInferenceRoute).toBe("FrontierApiRoute");
    expect(repA.generalInferenceRoute).toBe("SelfHostedOpenRoute");
    expect(repA.minorJudgeRoute).toBe("FrontierApiRoute");
    expect(repA.allInvariantsHold).toBe(true);

    const snap = await corpA.repository.snapshot();
    expect(snap.sponsorshipDeals.length).toBe(1);
    expect(snap.demandOffers.length).toBe(2);
    expect(snap.computeBatches.length).toBe(1);
    expect(snap.missions.length).toBe(1);
    expect(snap.videoSessions.length).toBe(1);
    expect(snap.evolutionProposals.length).toBe(1);
    expect(snap.flywheelExports).toMatchObject([{ kSize: 25, rowCount: 26 }]);
    expect(snap.memberAssemblyVotes.length).toBe(1);
    expect(snap.costPerMauDaily.length).toBeGreaterThanOrEqual(3);
    const corpC = new AutonomousCorporation({ clock: new SimClock(START_MS), seed: "multi-day-7" });
    const first = buildDays()[0]!;
    const records = first.flywheelSpans!;
    const held = await corpC.runAutonomousDay({ ...first, flywheelSpans: records.filter((_, i) => i !== 24) });
    expect(held.flywheelDpExported).toBe(false);
    expect(corpC.modelFlywheel.getState().dpEpsilonSpentScaled).toBe(0);
    expect((await corpC.repository.snapshot()).flywheelExports).toEqual([]);
    const changed = new AutonomousCorporation({ clock: new SimClock(START_MS) });
    await changed.runAutonomousDay({ ...first, dpExportEpsilon: undefined });
    expect(changed.modelFlywheel.activeContributorCount()).toBe(25);
    changed.ageAuthority.flagMinorSignal("adult_fw_0");
    const snapshot = changed.ageAuthority.snapshot();
    changed.ageAuthority.restore(snapshot);
    expect.soft(changed.modelFlywheel.activeContributorCount()).toBe(24);
    expect(changed.modelFlywheel.generateCaAb2013Manifest({
      datasetName: "coordination", intendedPurpose: "quality review",
    })).toMatchObject({ ok: true, manifest: { dataPointCount: 24 } });
    const retry = await changed.runAutonomousDay({ city: "nyc", appId: "ntwrk", activeMau: 100, baseRevenueCents: 0,
      infraCostCents: 0, dpExportEpsilon: 0.4 });
    expect.soft(retry.flywheelDpExported).toBe(false);
    expect.soft(changed.modelFlywheel.getState().dpEpsilonSpentScaled).toBe(0);
    expect.soft((await changed.repository.snapshot()).flywheelExports).toEqual([]);
    const removed = await createPlatformErasureBridge(changed).erasePerson("adult_fw_0");
    expect(removed.purgedRecords).toBe(2);
    for (const appId of ["friends", "slop", "ntwrk"] as const) {
      const scoped = new AutonomousCorporation({ clock: new SimClock(START_MS) });
      const offers = first.demandOffers!.map(offer => ({ ...offer, appId }));
      const invalid = offers.map(offer => ({ ...offer, kSize: 24 }));
      const result = await scoped.runAutonomousDay({ city: "nyc", activeMau: 100, appId,
        baseRevenueCents: 100, infraCostCents: 100, demandOffers: [...invalid, ...offers] });
      expect(result.demandBidClearedCents).toBe(500);
      expect((await scoped.repository.snapshot()).demandOffers.map(offer => offer.appId)).toEqual([appId, appId]);
    }
  });
});

describe("Autonomous Corporation Package — Live Loopback HTTP Round-Trips (All 9 /mock/corp/* Services)", () => {
  let mock: MockServicesServer;
  let clock: SimClock;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    clock = new SimClock(START_MS);
    mock = await startMockServices({ port: 0, clock, seed: 88 });
    const env = buildMockServicesEnv(mock.url);
    for (const key of [
      "CORP_TREASURY_BASE_URL",
      "CORP_SPONSORSHIP_BASE_URL",
      "CORP_DEMAND_EXCHANGE_BASE_URL",
      "CORP_COMPUTE_POOL_BASE_URL",
      "CORP_MISSIONS_BASE_URL",
      "CORP_VIDEO_AVATAR_BASE_URL",
      "CORP_EVOLUTION_BASE_URL",
      "CORP_CHANNELS_BASE_URL",
      "CORP_GPU_BASE_URL",
      "CORP_GITHUB_BASE_URL",
    ]) {
      savedEnv[key] = process.env[key];
      process.env[key] = env[key];
    }
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seed: 88, startMs: START_MS }),
    });
  });

  it("round-trips all 9 /mock/corp/* env-bound HTTP clients with Idempotency-Key & pagination", async () => {
    // 1. corp-treasury (via CORP_TREASURY_BASE_URL — zero baseUrl passed!)
    const treasuryClient = new TreasuryHttpClient();
    const accts = await treasuryClient.listAccounts({ limit: 2 });
    expect(accts.status).toBe(200);
    expect((accts.data.accounts as unknown[]).length).toBe(2);
    expect(accts.data.hasMore).toBe(true);

    const ledgerEntry = await treasuryClient.postLedgerEntry(
      { amountCents: 100_000 },
      { idempotencyKey: "tr-idem-1" },
    );
    expect(ledgerEntry.status).toBe(201);
    const ledgerReplay = await treasuryClient.postLedgerEntry(
      { amountCents: 100_000 },
      { idempotencyKey: "tr-idem-1" },
    );
    expect(ledgerReplay.headers["x-idempotent-replayed"]).toBe("true");

    // 2. corp-sponsorship (via CORP_SPONSORSHIP_BASE_URL)
    const sponsorClient = new SponsorshipHttpClient();
    const coh = await sponsorClient.createCohort(
      { k: 30, city: "nyc", category: "builders", summary: "30 adult builders" },
      { idempotencyKey: "sp-coh-1" },
    );
    expect(coh.status).toBe(201);
    const cohortId = String((coh.data.cohort as Record<string, unknown>).id);
    const prop = await sponsorClient.createProposal({
      cohortId,
      sponsorName: "Acme",
      eventName: "SoHo Salon",
      amountCents: 100_000,
    });
    const propId = String((prop.data.proposal as Record<string, unknown>).id);
    await sponsorClient.postMessage(propId, { from: "sponsor", kind: "counter_offer", amountCents: 80_000, text: "$800" });
    await sponsorClient.postMessage(propId, { from: "agent", kind: "accept", text: "Accepted" });
    await sponsorClient.depositEscrow(propId, 90_000);
    await sponsorClient.submitProof(propId, { attendanceCount: 30, mediaHashes: ["h1"] });
    const rel = await sponsorClient.releaseEscrow(propId);
    expect(rel.status).toBe(200);
    expect((rel.data.proposal as Record<string, unknown>).payoutReleasedCents).toBe(80_000);
    expect((rel.data.proposal as Record<string, unknown>).refundCents).toBe(10_000);

    // 3. corp-demand-exchange (via CORP_DEMAND_EXCHANGE_BASE_URL)
    const dexClient = new DemandExchangeHttpClient();
    const adm = await dexClient.admitStage1({ slotKey: "coffee_nyc", expectedUtility: 88 });
    expect(adm.status).toBe(201);
    const admId = String((adm.data.admission as Record<string, unknown>).id);
    const holdFill = await dexClient.createFill({
      admissionId: admId,
      sponsorId: "sp_1",
      memberId: "m_1",
      holdoutBucket: 5,
      bidCents: 250,
    });
    expect(holdFill.status).toBe(201);
    expect((holdFill.data.fill as Record<string, unknown>).outcome).toBe("holdout_organic");

    // 4. corp-compute-pool (via CORP_COMPUTE_POOL_BASE_URL)
    const cmpClient = new ComputePoolHttpClient();
    const bat = await cmpClient.submitBatch({
      contributorId: "c_cloud",
      tier: "CloudGPU",
      tokensProcessed: 15_000,
      rewardCents: 150,
      expectedToplocHash: "expected_corp_hash",
    });
    expect(bat.status).toBe(201);
    const bObj = bat.data.batch as Record<string, unknown>;
    expect(bObj.tier).toBe("cloud_gpu_fiat");
    expect(bObj.expectedToplocHash).toBeUndefined();
    const ver = await cmpClient.verifyBatch(String(bObj.id), "expected_corp_hash");
    expect(ver.status).toBe(200);

    // 5. corp-missions (via CORP_MISSIONS_BASE_URL)
    const msnClient = new MissionsHttpClient();
    const mCamp = await msnClient.createCampaign({ title: "NYC Salon Mission", city: "nyc", tier1_payout_cents: 0 });
    expect(mCamp.status).toBe(201);
    const mCampId = String((mCamp.data.campaign as Record<string, unknown>).id);
    const mPrf = await msnClient.submitProof({
      campaignId: mCampId,
      promoterId: "p_1",
      phoneLineType: "mobile",
      qrCode: "QR-HTTP-1",
      nonce: "N-HTTP-1",
      mediaHash: "M-HTTP-1",
    });
    expect(mPrf.status).toBe(201);

    // 6. corp-video-avatar (via CORP_VIDEO_AVATAR_BASE_URL)
    const vidClient = new VideoOutreachHttpClient();
    const sess = await vidClient.createSession({
      provider: "livekit",
      purpose: "sponsor_pitch",
      counterpartyName: "Harbor Labs",
      disclosed: true,
    });
    expect(sess.status).toBe(201);
    const sessId = String((sess.data.session as Record<string, unknown>).id);
    const ended = await vidClient.endSession(sessId, 2);
    expect(ended.status).toBe(200);

    // 7. corp-evolution + flywheel (via CORP_EVOLUTION_BASE_URL)
    const evoClient = new SelfEvolutionHttpClient();
    const evoProp = await evoClient.createProposal({
      title: "Update formatting",
      changedPaths: ["packages/core/src/ics.ts"],
    });
    expect(evoProp.status).toBe(201);
    const fwClient = new ModelFlywheelHttpClient();
    const fwKey = await fwClient.registerKey({ keyId: "k_http_1", memberId: "m_http_1", memberAge: 30 });
    expect(fwKey.status).toBe(201);

    // 8. corp-channels (via CORP_CHANNELS_BASE_URL)
    const chClient = new ChannelsHttpClient();
    const chSend = await chClient.sendUnified({
      to: "+12125550177",
      body: "Salon confirmed for 7pm.",
      channel: "rcs",
      rcsCapable: false,
      fallbackOrder: ["rcs", "whatsapp", "telegram", "sms"],
    });
    expect(chSend.status).toBe(201);

    // 9. corp-gpu + corp-github (via CORP_GPU_BASE_URL & CORP_GITHUB_BASE_URL)
    const gpuClient = new GpuHttpClient();
    const gpuJob = await gpuClient.submitJob({
      provider: "runpod",
      kind: "inference",
      gpuType: "H100-80GB",
      billingRail: "fiat_usd",
    });
    expect(gpuJob.status).toBe(201);

    const ghClient = new GithubHttpClient();
    const ghPr = await ghClient.createPullRequest("thenetwork", "core", {
      title: "Routine helper",
      changedPaths: ["packages/core/src/ics.ts"],
    });
    expect(ghPr.status).toBe(201);
  });

  it("F72 ModelFlywheelEngine: re-registering an existing key id does not erase another member's key", async () => {
    const clock = new SimClock(START_MS);
    const engine = new ModelFlywheelEngine({ clock, rng: new Rng("fw-key-reuse") });

    const keyA = await engine.registerAdultKey("adult_a", 29, "key_a");
    expect(keyA.ok).toBe(true);
    const keyB = await engine.registerAdultKey("adult_b", 33, "key_b");
    expect(keyB.ok).toBe(true);

    const makeSpan = (personId: string, traceId: string): TrajectorySpan => ({
      schemaVersion: 1,
      traceId,
      spanId: `${traceId}_sp`,
      app: "ntwrk",
      city: "nyc",
      kind: "turn",
      name: "coordination_outcome",
      startedAt: clock.now(),
      durationMs: 320,
      personId,
      isMinor: false,
      status: "ok",
    });

    const ing = await engine.ingestTrajectorySpan({
      span: makeSpan("adult_a", "t_own"),
      memberAge: 29,
      explicitOptIn: true,
      sourceKind: "OptInFirstPartyAdult",
      keyId: "key_a",
    });
    expect(ing.ok).toBe(true);
    if (!ing.ok) return;

    const foreign = await engine.registerAdultKey("adult_b", 33, "key_a");
    expect(foreign.ok).toBe(false);
    if (!foreign.ok) expect(foreign.code).toBe("KEY_ALREADY_EXISTS");

    const ownAgain = await engine.registerAdultKey("adult_a", 29, "key_a");
    expect(ownAgain.ok).toBe(false);
    if (!ownAgain.ok) expect(ownAgain.code).toBe("KEY_ALREADY_EXISTS");

    const kept = engine.getKey("key_a");
    expect(kept?.memberId).toBe("adult_a");
    expect(kept?.status).toBe("KeyActive");
    expect(engine.getKey("key_b")?.memberId).toBe("adult_b");

    const ing2 = await engine.ingestTrajectorySpan({
      span: makeSpan("adult_a", "t_own2"),
      memberAge: 29,
      explicitOptIn: true,
      sourceKind: "OptInFirstPartyAdult",
      keyId: "key_a",
    });
    expect(ing2.ok).toBe(true);
    expect(engine.listRecords()).toHaveLength(2);
    expect((await engine.decryptRecord(ing.record.recordId))?.traceId).toBe("t_own");

    const shredded = await engine.shredKey("key_a");
    expect(shredded.ok).toBe(true);
    if (!shredded.ok) return;
    expect(shredded.purgedRecords).toBe(2);
    expect(engine.getKey("key_b")?.status).toBe("KeyActive");
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("F72 ModelFlywheelEngine: an auto-generated key id never overwrites an existing key", async () => {
    const clock = new SimClock(START_MS);
    const engine = new ModelFlywheelEngine({ clock, rng: new Rng("fw-key-auto") });

    const explicit = await engine.registerAdultKey("adult_a", 29, "fw_key_1");
    expect(explicit.ok).toBe(true);
    if (!explicit.ok) return;
    expect(explicit.key.keyId).toBe("fw_key_1");

    const firstAuto = await engine.registerAdultKey("adult_b", 33);
    expect(firstAuto.ok).toBe(true);
    if (!firstAuto.ok) return;
    expect(firstAuto.key.keyId).toBe("fw_key_2");
    expect(engine.getKey("fw_key_1")?.memberId).toBe("adult_a");
    expect(engine.getKey("fw_key_2")?.memberId).toBe("adult_b");
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("F72b ModelFlywheelEngine: an explicit approved domain cannot relabel a private-DM span into the flywheel", async () => {
    const clock = new SimClock(START_MS);
    const engine = new ModelFlywheelEngine({ clock, rng: new Rng("fw-dm-relabel") });

    for (const app of ["friends", "slop"] as const) {
      const res = await engine.ingestTrajectorySpan({
        span: {
          schemaVersion: 1,
          traceId: `dm_${app}`,
          spanId: `dm_${app}_sp`,
          app,
          city: "nyc",
          kind: "turn",
          name: "private_dm",
          startedAt: clock.now(),
          durationMs: 120,
          personId: "adult_dm",
          isMinor: false,
          status: "ok",
        },
        memberAge: 28,
        explicitOptIn: true,
        sourceKind: "OptInFirstPartyAdult",
        domainKind: "ApprovedAdultCoordinationOutcome",
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("PRIVATE_DM_EXPORT_PROHIBITED");
    }
    expect(engine.listRecords()).toHaveLength(0);
    expect(engine.getState().activeAdultRecords).toBe(0);

    const approved = await engine.ingestTrajectorySpan({
      span: {
        schemaVersion: 1,
        traceId: "coord_1",
        spanId: "coord_1_sp",
        app: "ntwrk",
        city: "nyc",
        kind: "turn",
        name: "coordination_outcome",
        startedAt: clock.now(),
        durationMs: 120,
        personId: "adult_dm",
        isMinor: false,
        status: "ok",
      },
      memberAge: 28,
      explicitOptIn: true,
      sourceKind: "OptInFirstPartyAdult",
      domainKind: "ApprovedAdultCoordinationOutcome",
    });
    expect(approved.ok).toBe(true);
    expect(engine.listRecords()).toHaveLength(1);
    expect(engine.verifyInvariants()).toBe(true);
  });
});
