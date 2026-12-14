import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DAY, SimClock } from "../../core/src/clock.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import {
  decryptTrajectoryPayload,
  encryptTrajectoryPayload,
  PgTrajectoryKeyRing,
  trajectoryTombstoneHash,
} from "../../core/src/trajectory/keyring.ts";
import { devPgUp, DEV_PG_PORT } from "../../db/dev-pg.ts";
import { migrate } from "../../db/migrate.ts";
import {
  businessPack,
  computeCitySupplyDemand,
  datingPack,
  friendshipPack,
  localEmbed,
  networkPack,
  resolveConfig,
  World,
  type AppPack,
  type CitySupplyDemandSignal,
} from "../../engine/src/index.ts";
import { baseMember, emptyInput } from "../../engine/src/testkit.ts";
import { Accounts } from "../../platform/src/accounts.ts";
import { APPS } from "../../platform/src/apps.ts";
import { PgPeopleStore } from "../../platform/src/pg-store.ts";
import { pgAvailable } from "../../platform/test/pg.ts";
import {
  AutonomousCorporation,
  bridgeSupplyDemandToCorporation,
  createPgCorpRepository,
  createPlatformErasureBridge,
  type CorpRepositorySnapshot,
} from "../src/index.ts";

const USER = process.env.USER?.trim() || "postgres";
const ADMIN_URL = `postgres://${encodeURIComponent(USER)}@localhost:${DEV_PG_PORT}/postgres`;
const TEST_MASTER_KEY = "thenetwork-pg16-corporation-master-key-v1-32bytes!";
const FIXED_NOW_MS = Date.UTC(2026, 11, 6, 16, 0, 0);

const EXPECTED_CORP_TABLES = [
  "compute_batches",
  "cost_per_mau_daily",
  "day_receipts",
  "demand_offers",
  "evolution_proposals",
  "flywheel_exports",
  "member_assembly_votes",
  "missions",
  "ownership_units",
  "sponsorship_deals",
  "treasury_ledger",
  "video_sessions",
] as const;

async function execAdmin(query: string): Promise<void> {
  const admin = new SQL({ url: ADMIN_URL, max: 1, idleTimeout: 5 });
  try {
    await admin.unsafe("set lock_timeout = '10s'");
    await admin.unsafe(query);
  } finally {
    await admin.close();
  }
}

async function expectCheckViolation(run: () => Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await run();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeDefined();
  const code = (caught as { code?: string })?.code;
  expect(code).toBe("23514");
}

describe.skipIf(!pgAvailable)("Autonomous Corporation Real PostgreSQL 16 Verification & Bridges", () => {
  const dbName = `corp_pg_proof_${process.pid}_${Math.abs(FIXED_NOW_MS % 100_000)}`;
  const dbUrl = `postgres://${encodeURIComponent(USER)}@localhost:${DEV_PG_PORT}/${dbName}`;
  let sql: SQL;

  beforeAll(async () => {
    if (process.env.LIVE_TEST_EXISTING_POSTGRES_ONLY !== "1") {
      await devPgUp();
    }
    await execAdmin(`drop database if exists ${dbName} with (force)`);
    await execAdmin(`create database ${dbName}`);
    const migrationRes = await migrate(dbUrl, { lockTimeout: "15s" });
    expect(migrationRes.applied).toContain("0130_corporation_and_hardening");
    sql = new SQL({ url: dbUrl, max: 4, idleTimeout: 10 });
  }, 120_000);

  afterAll(async () => {
    await sql?.close();
    await execAdmin(`drop database if exists ${dbName} with (force)`);
  }, 60_000);

  test("migrations create the corp.* tables + analytics.trajectory_dek_tombstones with FORCE ROW LEVEL SECURITY", async () => {
    const versionRows = await sql<{ server_version: string }[]>`show server_version`;
    expect(versionRows[0]?.server_version).toMatch(/^1[6-9]\./);

    const migRows = await sql<{ id: string }[]>`
      select id from public.__migrations where id = '0130_corporation_and_hardening'
    `;
    expect(migRows).toHaveLength(1);

    const corpRows = await sql<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      select c.relname, c.relrowsecurity, c.relforcerowsecurity
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'corp' and c.relkind = 'r'
      order by c.relname
    `;
    expect(corpRows.map((r) => r.relname)).toEqual([...EXPECTED_CORP_TABLES]);
    for (const row of corpRows) {
      expect(row.relrowsecurity, `RLS enabled on corp.${row.relname}`).toBe(true);
      expect(row.relforcerowsecurity, `FORCE RLS enabled on corp.${row.relname}`).toBe(true);
    }

    const tombRows = await sql<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      select c.relname, c.relrowsecurity, c.relforcerowsecurity
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'analytics' and c.relname = 'trajectory_dek_tombstones' and c.relkind = 'r'
    `;
    expect(tombRows).toHaveLength(1);
    expect(tombRows[0]!.relrowsecurity).toBe(true);
    expect(tombRows[0]!.relforcerowsecurity).toBe(true);
  });

  test("createPgCorpRepository round-trips corporation snapshots, restores twice idempotently, and enforces DB-level CHECK constraints", async () => {
    const repo = createPgCorpRepository(sql);

    await repo.insertTreasuryLedger({
      id: "led_pg_1",
      city: "nyc",
      appId: "shared",
      entryType: "revenue",
      amountCents: 250_000,
      balanceAfterCents: 250_000,
      currency: "USD",
      idempotencyKey: "idem_led_pg_1",
      referenceId: "cycle_pg_1",
      metadata: { source: "subscription", verified: true },
      createdAtMs: FIXED_NOW_MS,
    });

    await repo.upsertOwnershipUnit({
      id: "own_pg_1",
      holderId: "adult_holder_1",
      holderKind: "member",
      units: 500,
      vestedUnits: 250,
      minorExcluded: true,
      reason: "patronage_year_1",
      grantedAtMs: FIXED_NOW_MS,
      updatedAtMs: FIXED_NOW_MS,
    });

    await repo.insertAssemblyVote({
      id: "vote_pg_1",
      proposalId: "prop_assembly_1",
      voterId: "adult_voter_1",
      choice: "for",
      weightUnits: 50,
      minorExcluded: true,
      castAtMs: FIXED_NOW_MS,
    });

    await repo.upsertSponsorshipDeal({
      id: "sp_pg_1",
      sponsorName: "Blue Bottle NYC",
      city: "nyc",
      appId: "friends",
      status: "completed",
      budgetCents: 150_000,
      spentCents: 120_000,
      disclosureRequired: true,
      minorExcluded: true,
      startsAtMs: FIXED_NOW_MS,
      endsAtMs: FIXED_NOW_MS + DAY,
      createdAtMs: FIXED_NOW_MS,
      updatedAtMs: FIXED_NOW_MS + DAY,
    });

    await repo.upsertDemandOffer({
      id: "dm_pg_1",
      city: "sf",
      appId: "ntwrk",
      desireLane: "local_experience",
      kSize: 32,
      epsilonScaled: 125,
      minorExcluded: true,
      offerCents: 4_500,
      status: "fulfilled",
      topTags: ["coffee", "pottery", "adult_only"],
      createdAtMs: FIXED_NOW_MS,
      expiresAtMs: FIXED_NOW_MS + 7 * DAY,
    });

    await repo.upsertComputeBatch({
      id: "cb_pg_1",
      contributorId: "contrib_gpu_1",
      providerKind: "cloud_gpu",
      modelName: "qwen-3-72b",
      tokenCount: 500_000,
      toplocDigest: "a".repeat(64),
      verified: true,
      payoutCents: 3_200,
      minorSafetyRoutingProhibited: true,
      minorExcluded: true,
      status: "paid",
      createdAtMs: FIXED_NOW_MS,
      verifiedAtMs: FIXED_NOW_MS + 60_000,
    });

    await repo.upsertMission({
      id: "ms_pg_1",
      title: "Brooklyn Supper Club Host",
      city: "nyc",
      status: "active",
      tier1PayoutCents: 0,
      d7VestPayoutCents: 1_500,
      d14VestPayoutCents: 2_500,
      dailyBoostCapCents: 3_000,
      ftcDisclosureRequired: true,
      minorExcluded: true,
      createdAtMs: FIXED_NOW_MS,
      updatedAtMs: FIXED_NOW_MS,
    });

    await repo.upsertVideoSession({
      id: "vs_pg_1",
      provider: "simli",
      city: "nyc",
      appId: "marketing",
      status: "ended",
      durationSeconds: 240,
      costCents: 180,
      aiDisclosureShown: true,
      minorExcluded: true,
      createdAtMs: FIXED_NOW_MS,
      endedAtMs: FIXED_NOW_MS + 240_000,
    });

    await repo.upsertEvolutionProposal({
      id: "evo_pg_1",
      title: "Add weekend morning ceramics slot",
      proposerId: "corp_orchestrator",
      proposalKind: "parameter",
      status: "applied",
      invariantCheckPassed: true,
      touchesMinorSafety: false,
      minorExcluded: true,
      specRef: "packages/engine/src/packs/network/vocabulary.ts",
      createdAtMs: FIXED_NOW_MS,
      updatedAtMs: FIXED_NOW_MS + 30_000,
    });

    await repo.insertFlywheelExport({
      id: "fw_pg_1",
      city: "global",
      appId: "shared",
      datasetKind: "dpo",
      kSize: 40,
      epsilonScaled: 150,
      rowCount: 120,
      piiScrubbed: true,
      minorExcluded: true,
      objectKey: "clean-room/2026-12-06/fw_pg_1.jsonl.enc",
      createdAtMs: FIXED_NOW_MS,
    });

    await repo.upsertCostPerMauDaily({
      day: "2026-12-06",
      appId: "shared",
      city: "nyc",
      costCategory: "total",
      activeMau: 12_500,
      totalCostMicros: 3_750_000_000,
      costPerMauMicros: 300_000,
      throttleMode: "normal",
      updatedAtMs: FIXED_NOW_MS,
    });

    const snap1: CorpRepositorySnapshot = await repo.snapshot();
    const unsupported = structuredClone(snap1);
    Reflect.set(unsupported, "version", 2);
    await expect(repo.restore(unsupported)).rejects.toThrow(/unsupported corporation snapshot/i);
    expect(await repo.snapshot()).toEqual(snap1);
    expect(snap1.treasuryLedger).toHaveLength(1);
    expect(snap1.ownershipUnits).toHaveLength(1);
    expect(snap1.memberAssemblyVotes).toHaveLength(1);
    expect(snap1.sponsorshipDeals).toHaveLength(1);
    expect(snap1.demandOffers).toHaveLength(1);
    expect(snap1.demandOffers[0]!.topTags).toEqual(["coffee", "pottery", "adult_only"]);
    expect(snap1.computeBatches).toHaveLength(1);
    expect(snap1.missions).toHaveLength(1);
    expect(snap1.videoSessions).toHaveLength(1);
    expect(snap1.evolutionProposals).toHaveLength(1);
    expect(snap1.flywheelExports).toHaveLength(1);
    expect(snap1.costPerMauDaily).toHaveLength(1);
    expect(snap1.costPerMauDaily[0]!.day).toBe("2026-12-06");

    // Restore TWICE to prove full idempotency across all 11 tables.
    await repo.restore(snap1);
    await repo.restore(snap1);
    const snap2 = await repo.snapshot();
    expect(snap2).toEqual(snap1);

    // Direct SQL probes bypassing TypeScript guards: DB-level CHECK constraints MUST reject every violation!
    // 1. k_size < 25
    await expectCheckViolation(() => sql`
      insert into corp.demand_offers (
        id, city, app_id, desire_lane, k_size, epsilon_scaled, minor_excluded,
        offer_cents, status, top_tags, created_at, expires_at
      ) values (
        'bad_k_dm', 'nyc', 'ntwrk', 'social', 24, 100, true,
        500, 'open', '{}', now(), now() + interval '1 day'
      )
    `);
    await expectCheckViolation(() => sql`
      insert into corp.flywheel_exports (
        id, city, app_id, dataset_kind, k_size, epsilon_scaled, row_count,
        pii_scrubbed, minor_excluded, object_key
      ) values (
        'bad_k_fw', 'global', 'shared', 'dpo', 24, 100, 10, true, true, 'bad/key'
      )
    `);

    // 2. epsilon_scaled > 200
    await expectCheckViolation(() => sql`
      insert into corp.demand_offers (
        id, city, app_id, desire_lane, k_size, epsilon_scaled, minor_excluded,
        offer_cents, status, top_tags, created_at, expires_at
      ) values (
        'bad_eps_dm', 'nyc', 'ntwrk', 'social', 30, 201, true,
        500, 'open', '{}', now(), now() + interval '1 day'
      )
    `);
    await expectCheckViolation(() => sql`
      insert into corp.flywheel_exports (
        id, city, app_id, dataset_kind, k_size, epsilon_scaled, row_count,
        pii_scrubbed, minor_excluded, object_key
      ) values (
        'bad_eps_fw', 'global', 'shared', 'dpo', 30, 201, 10, true, true, 'bad/eps'
      )
    `);

    // 3. tier1_payout_cents > 0
    await expectCheckViolation(() => sql`
      insert into corp.missions (
        id, title, city, status, tier1_payout_cents, d7_vest_payout_cents,
        d14_vest_payout_cents, daily_boost_cap_cents, ftc_disclosure_required, minor_excluded
      ) values (
        'bad_t1_ms', 'Immediate Cashout Violation', 'nyc', 'active', 100, 500, 1000, 3000, true, true
      )
    `);

    // 4. minor_excluded = false
    await expectCheckViolation(() => sql`
      insert into corp.ownership_units (
        id, holder_id, holder_kind, units, vested_units, minor_excluded, reason
      ) values ('bad_minor_own', 'm1', 'member', 10, 0, false, 'bad')
    `);
    await expectCheckViolation(() => sql`
      insert into corp.member_assembly_votes (
        id, proposal_id, voter_id, choice, weight_units, minor_excluded
      ) values ('bad_minor_vote', 'p1', 'v1', 'for', 1, false)
    `);
    await expectCheckViolation(() => sql`
      insert into corp.sponsorship_deals (
        id, sponsor_name, city, app_id, status, budget_cents, spent_cents, disclosure_required, minor_excluded
      ) values ('bad_minor_sp', 'Sponsor', 'nyc', 'friends', 'draft', 1000, 0, true, false)
    `);
    await expectCheckViolation(() => sql`
      insert into corp.compute_batches (
        id, contributor_id, provider_kind, model_name, token_count, toploc_digest,
        verified, payout_cents, minor_safety_routing_prohibited, minor_excluded, status
      ) values ('bad_minor_cb', 'c1', 'cloud_gpu', 'm', 100, 'abc', false, 0, true, false, 'submitted')
    `);
    await expectCheckViolation(() => sql`
      insert into corp.video_sessions (
        id, provider, city, app_id, status, duration_seconds, cost_cents, ai_disclosure_shown, minor_excluded
      ) values ('bad_minor_vs', 'simli', 'nyc', 'marketing', 'created', 0, 0, true, false)
    `);
    await expectCheckViolation(() => sql`
      insert into corp.evolution_proposals (
        id, title, proposer_id, proposal_kind, status, invariant_check_passed, touches_minor_safety, minor_excluded
      ) values ('bad_minor_evo', 'bad', 'bot', 'parameter', 'draft', false, false, false)
    `);
    await expectCheckViolation(() => sql`
      insert into corp.missions (
        id, title, city, status, tier1_payout_cents, d7_vest_payout_cents,
        d14_vest_payout_cents, daily_boost_cap_cents, ftc_disclosure_required, minor_excluded
      ) values ('bad_minor_ms', 'Minor Mission', 'nyc', 'draft', 0, 0, 0, 3000, true, false)
    `);
  });

  test("PgTrajectoryKeyRing on real Postgres 16 creates DEK, shreds with durable tombstone, and never resurrects key_version=1", async () => {
    const clock = new SimClock(FIXED_NOW_MS);
    const keyRing = new PgTrajectoryKeyRing({ sql, masterKey: TEST_MASTER_KEY, clock });
    const personId = randomUUID();
    const expectedHash = trajectoryTombstoneHash(personId);

    const created = await keyRing.getOrCreateDek({
      personId,
      isMinor: false,
      dayKey: "2026-12-06",
    });
    expect(created).not.toBe("redacted");
    if (created === "redacted") throw new Error("unexpected redacted DEK");
    expect(created.dekRef).toBe(`person:${personId}:v1`);

    const dekRowsBefore = await sql<{ key_version: number }[]>`
      select key_version from analytics.trajectory_deks where person_id = ${personId}::uuid
    `;
    expect(dekRowsBefore).toHaveLength(1);
    expect(Number(dekRowsBefore[0]!.key_version)).toBe(1);

    const ciphertext = encryptTrajectoryPayload({ topic: "adult_meetup", score: 92 }, created.key, created.dekRef);
    const resolvedBefore = await keyRing.resolveDek(created.dekRef);
    expect(resolvedBefore).toBeDefined();
    expect(decryptTrajectoryPayload(ciphertext, resolvedBefore!, created.dekRef)).toEqual({
      topic: "adult_meetup",
      score: 92,
    });

    // Shred the person's DEK on real Postgres 16.
    await keyRing.shredPerson(personId);

    const dekRowsAfter = await sql<{ key_version: number }[]>`
      select key_version from analytics.trajectory_deks where person_id = ${personId}::uuid
    `;
    expect(dekRowsAfter).toHaveLength(0);

    const tombstoneRows = await sql<{ person_id_hash: string }[]>`
      select person_id_hash from analytics.trajectory_dek_tombstones where person_id_hash = ${expectedHash}
    `;
    expect(tombstoneRows).toHaveLength(1);
    expect(tombstoneRows[0]!.person_id_hash).toBe(expectedHash);

    // Same instance MUST return "redacted" and NEVER resurrect key_version=1.
    expect(await keyRing.isShredded(personId)).toBe(true);
    expect(await keyRing.resolveDek(created.dekRef)).toBeUndefined();
    expect(
      await keyRing.getOrCreateDek({ personId, isMinor: false, dayKey: "2026-12-06" }),
    ).toBe("redacted");

    // Brand-new cold PgTrajectoryKeyRing (simulating process restart) MUST ALSO read the PG tombstone!
    const restartedKeyRing = new PgTrajectoryKeyRing({ sql, masterKey: TEST_MASTER_KEY, clock });
    expect(await restartedKeyRing.isShredded(personId)).toBe(true);
    expect(
      await restartedKeyRing.getOrCreateDek({ personId, isMinor: false, dayKey: "2026-12-06" }),
    ).toBe("redacted");
    expect(await restartedKeyRing.resolveDek(created.dekRef)).toBeUndefined();

    const dekRowsPostAttempt = await sql<{ key_version: number }[]>`
      select key_version from analytics.trajectory_deks where person_id = ${personId}::uuid
    `;
    expect(dekRowsPostAttempt).toHaveLength(0);
  });

  test("computeCitySupplyDemand pack-ID mapping + bridgeSupplyDemandToCorporation feeds Sponsorship (k>=5) and SelfEvolution (k>=10)", () => {
    // 1. Verify computeCitySupplyDemand exported from @thenetwork/engine maps dating/friendship/business/ntwrk pack IDs cleanly.
    const datingInput = emptyInput(FIXED_NOW_MS);
    for (let i = 0; i < 30; i += 1) {
      datingInput.members.push(baseMember(`sf_adult_${i}`, { homeCity: "sf" }));
    }
    const datingWorld = new World(datingInput, resolveConfig({ cities: ["sf"] }), localEmbed, datingPack);
    const friendsWorld = new World(datingInput, resolveConfig({ cities: ["sf"] }), localEmbed, friendshipPack);
    const businessWorld = new World(datingInput, resolveConfig({ cities: ["sf"] }), localEmbed, businessPack);
    const ntwrkWorld = new World(datingInput, resolveConfig({ cities: ["sf"] }), localEmbed, networkPack);

    // With 3 eligible candidates: dating ("slop") -> "dense" (>=3), while friends/peon/ntwrk -> "medium" (2..5).
    const threeEligible = [1, 2, 3].map((i) => ({
      c: {
        key: `cand_${i}`,
        kind: "intro" as const,
        generator: "intent_to_capability" as const,
        category: "social" as const,
        participants: ["sf_adult_0", `sf_adult_${i}`],
        roles: { sf_adult_0: "peer" as const, [`sf_adult_${i}`]: "peer" as const },
        format: "one_to_one" as const,
        objective: `Match ${i}`,
        city: "sf" as const,
        channels: new Set(["match"]),
        evidence: {},
        fit: 0.8,
        benefit: { sf_adult_0: 0.8, [`sf_adult_${i}`]: 0.8 },
        warm: 0,
        alternates: [],
        exploration: false,
        safetyClass: "low" as const,
        timeSensitive: false,
        riskText: "",
      },
      components: {
        fit: 0.8,
        mutualBenefit: 0.8,
        warmPath: 0,
        novelty: 0.5,
        timingFit: 0.8,
        activationCost: 0.1,
        interruptionCost: 0.1,
        load: 0,
        repetition: 0,
        socialRisk: 0.05,
        confidence: 0.9,
      },
      score: 0.75,
      threshold: 0.5,
      eligible: true,
      reasons: [],
    }));

    expect(computeCitySupplyDemand(datingWorld, threeEligible, [])[0]?.densityTier).toBe("dense");
    expect(computeCitySupplyDemand(friendsWorld, threeEligible, [])[0]?.densityTier).toBe("medium");
    expect(computeCitySupplyDemand(businessWorld, threeEligible, [])[0]?.densityTier).toBe("medium");
    expect(computeCitySupplyDemand(ntwrkWorld, threeEligible, [])[0]?.densityTier).toBe("medium");

    // Also test non-canonical domain alias pack IDs ("dating", "friendship", "business").
    const aliasDatingWorld = new World(datingInput, resolveConfig({ cities: ["sf"] }), localEmbed, {
      ...datingPack,
      id: "dating" as unknown as AppPack["id"],
    });
    const aliasBusinessWorld = new World(datingInput, resolveConfig({ cities: ["sf"] }), localEmbed, {
      ...businessPack,
      id: "business" as unknown as AppPack["id"],
    });
    const aliasFriendsWorld = new World(datingInput, resolveConfig({ cities: ["sf"] }), localEmbed, {
      ...friendshipPack,
      id: "friendship" as unknown as AppPack["id"],
    });
    expect(computeCitySupplyDemand(aliasDatingWorld, threeEligible, [])[0]?.densityTier).toBe("dense");
    expect(computeCitySupplyDemand(aliasBusinessWorld, threeEligible, [])[0]?.densityTier).toBe("medium");
    expect(computeCitySupplyDemand(aliasFriendsWorld, threeEligible, [])[0]?.densityTier).toBe("medium");

    // 2. Bridge multi-city CitySupplyDemandSignal[] into AutonomousCorporation.
    const corp = new AutonomousCorporation({
      clock: new SimClock(FIXED_NOW_MS),
      seed: "bridge-supply-demand-test",
    });

    const signals: CitySupplyDemandSignal[] = [
      // Below sponsorship gap threshold (unmet=3 < 5): neither engine triggered.
      {
        city: "miami",
        activeAdults: 40,
        openIntents: 20,
        eligibleCandidates: 18,
        selectedProposals: 17,
        unmatchedIntents: 2,
        belowThresholdIntents: 1,
        fillRate: 0.85,
        densityTier: "dense",
      },
      // k >= 5 sponsorship gap (unmet=6) with activeAdults=32 (>= 25): Sponsorship cohort created, Evolution not triggered (< 10).
      {
        city: "sf",
        activeAdults: 32,
        openIntents: 16,
        eligibleCandidates: 5,
        selectedProposals: 10,
        unmatchedIntents: 4,
        belowThresholdIntents: 2,
        fillRate: 0.625,
        densityTier: "medium",
      },
      // k >= 25 unmet cluster (unmet=28) with activeAdults=45 (>= 25): BOTH Sponsorship cohort AND SelfEvolution proposal created!
      {
        city: "nyc",
        activeAdults: 45,
        openIntents: 40,
        eligibleCandidates: 4,
        selectedProposals: 12,
        unmatchedIntents: 18,
        belowThresholdIntents: 10,
        fillRate: 0.3,
        densityTier: "medium",
      },
      // k >= 5 gap (unmet=6) but activeAdults=14 (< 25): honestly deferred under k >= 25 anonymity invariant!
      {
        city: "chicago",
        activeAdults: 14,
        openIntents: 8,
        eligibleCandidates: 1,
        selectedProposals: 2,
        unmatchedIntents: 5,
        belowThresholdIntents: 1,
        fillRate: 0.25,
        densityTier: "sparse",
      },
    ];

    const bridgeRes = bridgeSupplyDemandToCorporation(signals, corp);
    expect(bridgeRes.processedCities).toBe(4);
    expect(bridgeRes.sponsorshipCohorts.map((c) => c.city)).toEqual(["sf", "nyc"]);
    expect(bridgeRes.sponsorshipCohorts.every((c) => c.cohortSize >= 25 && !c.hasMinorAttendees)).toBe(true);
    expect(bridgeRes.skippedSponsorshipGaps).toHaveLength(1);
    expect(bridgeRes.skippedSponsorshipGaps[0]).toMatchObject({
      city: "chicago",
      status: "deferred_k_anonymity",
      code: "K_ANONYMITY_VIOLATION",
    });

    expect(bridgeRes.evolutionProposals).toHaveLength(1);
    expect(bridgeRes.evolutionProposals[0]!.state.phase).toBe("EvoProposedMemo");
    expect(bridgeRes.evolutionProposals[0]!.state.clusterSize).toBe(28);
    expect(bridgeRes.evolutionProposals[0]!.state.tier).toBe("Tier1Routine");
    expect(corp.selfEvolution.listProposals()).toHaveLength(1);
    expect(corp.verifyAllInvariants()).toBe(true);
  });

  test("two corporation workers persist both business days and deduplicate concurrent retries", async () => {
    const make = () => new AutonomousCorporation({ clock: new SimClock(FIXED_NOW_MS), repository: createPgCorpRepository(sql) });
    const day = { dayId: "parallel", city: "nyc", activeMau: 12, baseRevenueCents: 10000, infraCostCents: 500 };
    const [a, b] = await Promise.all([make().runAutonomousDay(day), make().runAutonomousDay(day)]);
    expect(a).toEqual(b);
    const c = await make().runAutonomousDay({ ...day, dayId: "next" });
    expect(c.treasuryCashCents).toBe(19000);
    expect(await sql`select id from corp.treasury_ledger where reference_id in ('parallel', 'next')`).toHaveLength(4);
    expect(await make().runAutonomousDay(day)).toEqual(a);
  });

  test("Platform Accounts.deleteAll() propagates GDPR erasure via onPersonErased -> createPlatformErasureBridge -> PgTrajectoryKeyRing + AgeAuthority", async () => {
    const clock = new SimClock(FIXED_NOW_MS);
    const keyRing = new PgTrajectoryKeyRing({ sql, masterKey: TEST_MASTER_KEY, clock });
    const repo = createPgCorpRepository(sql);
    const corp = new AutonomousCorporation({
      clock,
      seed: "pg-erasure-bridge-test",
      repository: repo,
      keyRing,
    });
    const erasureBridge = createPlatformErasureBridge(corp, { keyRing });

    const store = new PgPeopleStore(dbUrl);
    try {
      const accounts = new Accounts(store, {
        hashKey: "corp-pg-erasure-test-hash-key",
        now: () => clock.now(),
        apps: (id) => APPS[id],
        onPersonErased: erasureBridge.onPersonErased,
      });

      const phone = "+12125550199";
      const person = await accounts.createPerson(phone, "otp_sms", 29);

      // Ingest an opt-in adult trajectory span into ModelFlywheel (encrypted via real PgTrajectoryKeyRing on Postgres 16).
      const ingested = await corp.modelFlywheel.ingestTrajectorySpan({
        span: {
          schemaVersion: 1,
          traceId: "trace_gdpr_1",
          spanId: "span_gdpr_1",
          app: "ntwrk",
          city: "nyc",
          kind: "match_run",
          name: "coordination_outcome",
          startedAt: clock.now(),
          durationMs: 145,
          status: "ok",
          personId: person.id,
          isMinor: false,
        },
        memberAge: 29,
        ageEvidence: { personId: person.id, birthDate: "1997-06-15" },
        explicitOptIn: true,
        sourceKind: "OptInFirstPartyAdult",
        domainKind: "ApprovedAdultCoordinationOutcome",
      });
      expect(ingested.ok).toBe(true);
      if (!ingested.ok) throw new Error(ingested.reason);

      // Confirm payload decrypts and DEK exists on real Postgres 16 before GDPR erasure.
      const decryptedBefore = await corp.modelFlywheel.decryptRecord(ingested.record.recordId);
      expect(decryptedBefore?.traceId).toBe("trace_gdpr_1");
      const deksBefore = await sql<{ key_version: number }[]>`
        select key_version from analytics.trajectory_deks where person_id = ${person.id}::uuid
      `;
      expect(deksBefore).toHaveLength(1);

      // Trigger real GDPR account erasure through @thenetwork/platform Accounts.deleteAll().
      const deleted = await accounts.deleteAll({ e164: phone, personId: person.id });
      expect(deleted).toBe(true);

      // 1. Bridge received callback, shredded flywheel key + purged record + wrote tombstone + barred AgeAuthority.
      expect(erasureBridge.isErased(person.id)).toBe(true);
      const receipts = erasureBridge.listReceipts();
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({
        personId: person.id,
        purgedRecords: 1,
        keyRingShredded: true,
        ageAuthorityBarred: true,
      });
      expect(receipts[0]!.shreddedKeyIds).toContain(ingested.record.keyId);

      // 2. Flywheel record is purged and unreadable; DEK deleted and tombstone written on real Postgres 16.
      expect(corp.modelFlywheel.listRecords().filter((r) => r.memberId === person.id)).toHaveLength(0);
      expect(await corp.modelFlywheel.decryptRecord(ingested.record.recordId)).toBeUndefined();

      const deksAfter = await sql<{ key_version: number }[]>`
        select key_version from analytics.trajectory_deks where person_id = ${person.id}::uuid
      `;
      expect(deksAfter).toHaveLength(0);

      const expectedHash = trajectoryTombstoneHash(person.id);
      const tombsAfter = await sql<{ person_id_hash: string }[]>`
        select person_id_hash from analytics.trajectory_dek_tombstones where person_id_hash = ${expectedHash}
      `;
      expect(tombsAfter).toHaveLength(1);

      // 3. Cold PgTrajectoryKeyRing refuses DEK resurrection, and AgeAuthority permanently bars re-entry.
      const coldKeyRing = new PgTrajectoryKeyRing({ sql, masterKey: TEST_MASTER_KEY, clock });
      expect(
        await coldKeyRing.getOrCreateDek({ personId: person.id, isMinor: false, dayKey: "2026-12-06" }),
      ).toBe("redacted");

      const postErasureAge = corp.ageAuthority.assertAdult(
        { personId: person.id, statedAge: 29 },
        "Post-erasure commercial check",
      );
      expect(postErasureAge.ok).toBe(false);
      if (!postErasureAge.ok) {
        expect(postErasureAge.code).toBe("PERSON_BARRED");
      }
      expect(corp.verifyAllInvariants()).toBe(true);
    } finally {
      await store.close();
    }
  });
});
