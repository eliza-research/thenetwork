import { createCipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BufferedTrajectoryWriter,
  DAY,
  DEFAULT_MODEL,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_SURPLUS_BASE_URL,
  EngineRng,
  HOUR,
  MemoryTrajectoryBlobStore,
  MemoryTrajectoryKeyRing,
  MemoryTrajectoryManifestStore,
  PgTrajectoryKeyRing,
  SimClock,
  deriveMasterKek,
  endpointsFor,
  frontierJudgeLLM,
  isFrontierProvider,
  isFrontierReviewModel,
  maskPii,
  parseSelfHostedAllowlist,
  priceFor,
  resolveLlmBaseUrl,
  seedVenuesForCity,
  trajectoryTombstoneHash,
  unwrapDek,
  wrapDek,
  type MemberId,
  type ResponseInfo,
  type VenueRecord,
} from "../src/index.ts";
import { migrations } from "../../db/migrate.ts";
import { resolveConfig } from "../../engine/src/config.ts";
import { localEmbed } from "../../engine/src/embed.ts";
import { exchangeGenerator } from "../../engine/src/exchange.ts";
import { baseMember, emptyInput, facet } from "../../engine/src/testkit.ts";
import { buildWorld } from "../../engine/src/world.ts";
import { planFriendshipWeek } from "../../engine/src/packs/friendship/planner.ts";
import { PLAN_VENUES } from "../../network/src/plans.ts";
import {
  REVIEW_JUDGE_PROMPT_VERSION,
  REVIEW_JUDGE_REVIEWER,
  packetSuspect,
  type ReviewJudge,
  type ReviewPacket,
} from "../../engine/src/reviewJudge.ts";
import {
  CostLedger,
  MemoryCostSink,
  evaluateCashflowThrottle,
  recordPerMauCost,
} from "../../network/service/cost.ts";
import {
  ReviewJudgeWorker,
  isMinorRubricJudgeAllowed,
  reviewJudgeLimitsFromEnv,
  scaledReviewJudgeLimits,
} from "../../network/service/review-judge.ts";
import {
  SOURCING_DEMAND_K_ANONYMITY_FLOOR,
  getAnonymizedSourcingDemand,
} from "../../network/service/meetup-store.ts";
import { NetworkService } from "../../network/service/service.ts";
import { NetworkRuntime } from "../../network/service/runtime.ts";
import type { SQL } from "../src/runtime/postgres.ts";
import type { EngineInput } from "../../engine/src/types.ts";

const MASTER_KEY = "p0-hardening-test-master-key-at-least-32-bytes-long!!";

describe("P0/P1 Core, Engine, Network, and DB Hardening", () => {
  it("1. exchangeGenerator uses Unicode ↔ instead of <-> so valid swaps never trigger packet_suspect", () => {
    const now = Date.UTC(2026, 10, 10, 16, 0, 0);
    const alice = baseMember("m_alice", {
      name: "Alice",
      age: 29,
      homeCity: "nyc",
      joinedAt: now - 10 * DAY,
    });
    const bob = baseMember("m_bob", {
      name: "Bob",
      age: 31,
      homeCity: "nyc",
      joinedAt: now - 10 * DAY,
    });
    const input: EngineInput = {
      ...emptyInput(now),
      members: [alice, bob],
      presence: [
        { memberId: alice.id, city: "nyc", type: "home", areas: ["Williamsburg"] },
        { memberId: bob.id, city: "nyc", type: "home", areas: ["Williamsburg"] },
      ],
      exchangeItems: [
        {
          id: "ex_1",
          appId: "ntwrk",
          ref: "EX-001",
          memberId: alice.id,
          side: "offering",
          category: "items",
          subCategory: "items_general",
          mode: "swap",
          priceCents: 0,
          renewalCount: 0,
          title: "Road Bike",
          summary: "54cm commuter road bike in great shape",
          city: "nyc",
          neighborhood: "Williamsburg",
          tags: ["cycling", "bike"],
          status: "active",
          createdAt: now - DAY,
          updatedAt: now - DAY,
          expiresAt: now + 7 * DAY,
        },
        {
          id: "ex_2",
          appId: "ntwrk",
          ref: "EX-002",
          memberId: bob.id,
          side: "seeking",
          category: "items",
          subCategory: "items_general",
          mode: "swap",
          priceCents: 0,
          renewalCount: 0,
          title: "Foldable Kayak",
          summary: "Light foldable kayak for weekend Hudson trips",
          city: "nyc",
          neighborhood: "Williamsburg",
          tags: ["cycling", "bike"],
          status: "active",
          createdAt: now - DAY,
          updatedAt: now - DAY,
          expiresAt: now + 7 * DAY,
        },
      ],
    };
    const world = buildWorld(input, resolveConfig({}), localEmbed);
    const candidates = exchangeGenerator({
      w: world,
      memberExclusions: {},
      rng: new EngineRng(1),
      unmatchedIntents: new Set(),
    });
    const swap = candidates.find(c => c.objective.startsWith("Local swap:"));
    expect(swap).toBeDefined();
    expect(swap!.objective).toContain("↔");
    expect(swap!.objective).not.toContain("<->");
    const samplePacket: ReviewPacket = {
      app: "ntwrk",
      networkId: "ntwrk:nyc",
      oppId: "opp-swap-1",
      revision: 0,
      deadline: now + DAY,
      origin: "local_exchange",
      kind: "help",
      category: "help",
      lane: "Exchange",
      objective: swap!.objective,
      score: 0.9,
      components: null,
      exploration: false,
      rubric: "adult",
      roster: [],
      ageFacts: { rosterHasMinor: false, youngest: 29, oldest: 31, codeChecks: [] },
      plan: null,
      probes: [],
      replacements: [],
      basePacketHash: "b",
      packetHash: "p",
    };
    expect(packetSuspect(samplePacket, ["Alice", "Bob"])).toBe(false);
  });

  it("2. planFriendshipWeek keys facetsByMember by canonical memberId so aliased red lines are enforced", () => {
    const now = Date.UTC(2026, 10, 9, 14, 0, 0); // Monday 09:00 EST
    const canonical = baseMember("m_canon", { name: "Maya", age: 28, homeCity: "nyc", joinedAt: now - 30 * DAY });
    const peers = ["m_peer1", "m_peer2", "m_peer3", "m_peer4", "m_peer5"].map((id, i) =>
      baseMember(id, { name: `Peer${i}`, age: 28, homeCity: "nyc", joinedAt: now - 30 * DAY }),
    );
    const allMembers = [canonical, ...peers];

    const barVenue = PLAN_VENUES.find(v => v.activities.includes("restaurant_dinner")) ?? PLAN_VENUES[0]!;
    const baseSeedVenue = seedVenuesForCity("nyc")[0]!;
    const barOnlyRecord: VenueRecord = {
      ...baseSeedVenue,
      id: barVenue.id,
      name: barVenue.name,
      city: "nyc",
      neighborhood: barVenue.area,
      category: "cocktail_bar",
      allAges: false,
      isBarOnly: true,
      isAlcoholCentric: true,
      alcoholOptional: false,
      wheelchairAccessible: false,
      noiseLevel: "loud",
    };

    const input: EngineInput = {
      ...emptyInput(now),
      members: allMembers,
      idAliases: { ["m_alias_legacy" as MemberId]: canonical.id },
      presence: allMembers.map(m => ({ memberId: m.id, city: "nyc", type: "home", areas: [barVenue.area] })),
      facets: [
        facet("m_alias_legacy", now, "boundary", "strictly sober, no bars or alcohol, wheelchair accessible only", ["redline:strict_sober", "redline:wheelchair"]),
        ...allMembers.map(m =>
          facet(m.id, now, "interest", "dinner and coffee with friends", ["dinner", "coffee", "social"]),
        ),
      ],
    };

    const world = buildWorld(input, resolveConfig({}), localEmbed);
    const crewAtBar = {
      id: "crew-alias-test",
      city: "nyc" as const,
      members: [canonical.id, peers[0]!.id, peers[1]!.id],
      activityId: "restaurant_dinner",
      venueId: barVenue.id,
      cadenceDays: 7,
      hostRotation: [canonical.id, peers[0]!.id, peers[1]!.id],
      slot: { start: now - 4 * DAY },
      sessions: ["sess_1"],
      handedOff: false,
    };
    const week = planFriendshipWeek(world, {
      now,
      city: "nyc",
      venues: [barVenue],
      venueRecords: [barOnlyRecord],
      outcomes: [],
      crews: [crewAtBar],
      offered: [],
      evidence: new Map(),
    });
    // Because m_alias_legacy -> m_canon has strict_sober + wheelchair red lines,
    // the bar-only non-wheelchair venue MUST be rejected for both crew sessions and new plans!
    expect(week.sessions.some(s => s.venueId === barVenue.id)).toBe(false);
    for (const plan of week.plans) {
      if (plan.invited.includes(canonical.id)) {
        expect(plan.venueId).not.toBe(barVenue.id);
      }
    }
  });

  it("5. getAnonymizedSourcingDemand enforces k>=5 floor, excludes minors/holds, and scopes RLS per app", async () => {
    const scopesSeen: string[] = [];
    const ticketRows = [
      // 4 tickets in LA love -> below k=5 floor (must be suppressed!)
      ...Array.from({ length: 4 }, (_, i) => ({ city: "la", app_id: "love", member_id: `love_la_${i}` })),
      // 6 tickets in NYC friendship: 5 eligible adults + 1 minor/held -> 5 eligible (must appear under 'friendship' RLS!)
      ...Array.from({ length: 6 }, (_, i) => ({ city: "nyc", app_id: "friendship", member_id: `fr_nyc_${i}` })),
      // 5 tickets in SF ntwrk: 4 eligible adults + 1 held -> drops to 4 < 5 (must be suppressed!)
      ...Array.from({ length: 5 }, (_, i) => ({ city: "sf", app_id: "ntwrk", member_id: `nt_sf_${i}` })),
    ];

    let currentAppScope = "";
    const fakeTx = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join(" ").toLowerCase();
      if (q.includes("set_config('app.app_id'")) {
        currentAppScope = String(values[0]);
        scopesSeen.push(currentAppScope);
        return [];
      }
      if (q.includes("from platform.external_sourcing_tickets")) {
        expect(currentAppScope).toBe("love");
        return ticketRows;
      }
      if (q.includes("from network.members m") && q.includes("platform.matching_ages")) {
        expect(q).toContain("minor_signal_at is null");
        expect(q).toContain("staff_held");
        expect(q).toContain("report_held");
        expect(q).toContain("banned");
        const appId = String(values[0]);
        expect(currentAppScope).toBe(appId);
        if (appId === "friendship") {
          // 5 eligible adults, exclude fr_nyc_5 (minor/held)
          return Array.from({ length: 5 }, (_, i) => ({ member_id: `fr_nyc_${i}` }));
        }
        if (appId === "ntwrk") {
          // only 4 eligible adults after hold exclusion -> below k=5
          return Array.from({ length: 4 }, (_, i) => ({ member_id: `nt_sf_${i}` }));
        }
        return [];
      }
      if (q.includes("from network.facets f")) {
        expect(q).toContain("having count(distinct f.member_id) >=");
        expect(currentAppScope).toBe("friendship");
        return [{ tag: "climbing" }, { tag: "coffee" }];
      }
      return [];
    }) as unknown as SQL;
    Object.assign(fakeTx, {
      array: (v: unknown[]) => v,
      begin: async <T>(fn: (tx: SQL) => Promise<T>) => fn(fakeTx),
    });

    expect(SOURCING_DEMAND_K_ANONYMITY_FLOOR).toBe(5);
    // Even if caller passes minK: 1, floor is strictly clamped to >= 5
    const demand = await getAnonymizedSourcingDemand(fakeTx, undefined, { minK: 1 });
    expect(demand).toEqual([
      {
        city: "nyc",
        appId: "friendship",
        desireLane: "ideal_friends",
        openTicketCount: 5,
        topTags: ["climbing", "coffee"],
      },
    ]);
    expect(scopesSeen).toContain("friendship");
    expect(scopesSeen).toContain("ntwrk");
  });

  it("6. MemoryTrajectoryKeyRing and PgTrajectoryKeyRing enforce durable tombstones after shredPerson()", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 1, 12, 0, 0));
    const personId = "77777777-7777-4777-8777-777777777777";

    // In-memory keyring
    const memRing = new MemoryTrajectoryKeyRing(MASTER_KEY);
    const memFirst = await memRing.getOrCreateDek({ personId, dayKey: "2026-12-01" });
    expect(memFirst).not.toBe("redacted");
    await memRing.shredPerson(personId);
    expect(memRing.isShredded(personId)).toBe(true);
    expect(memRing.hasPersonDek(personId)).toBe(false);
    expect(await memRing.getOrCreateDek({ personId, dayKey: "2026-12-01" })).toBe("redacted");
    if (memFirst !== "redacted") {
      expect(await memRing.resolveDek(memFirst.dekRef)).toBeUndefined();
    }

    // Postgres keyring across two separate process instances
    const deks = new Map<string, { key_version: number; wrapped_dek: Uint8Array }>();
    const tombstones = new Set<string>();
    const fakeSql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join(" ").toLowerCase();
      if (q.includes("insert into analytics.trajectory_dek_tombstones")) {
        tombstones.add(String(values[0]));
        return [];
      }
      if (q.includes("from analytics.trajectory_dek_tombstones")) {
        return tombstones.has(String(values[0])) ? [{ hit: 1 }] : [];
      }
      if (q.includes("delete from analytics.trajectory_deks")) {
        deks.delete(String(values[0]));
        return [];
      }
      if (q.includes("insert into analytics.trajectory_deks")) {
        const pid = String(values[0]);
        const wrapped = values[1] as Uint8Array;
        if (!deks.has(pid)) {
          deks.set(pid, { key_version: 1, wrapped_dek: new Uint8Array(wrapped) });
          return [{ key_version: 1, wrapped_dek: new Uint8Array(wrapped) }];
        }
        return [];
      }
      if (q.includes("from analytics.trajectory_deks")) {
        const row = deks.get(String(values[0]));
        return row ? [{ key_version: row.key_version, wrapped_dek: new Uint8Array(row.wrapped_dek) }] : [];
      }
      return [];
    }) as unknown as SQL;

    const processA = new PgTrajectoryKeyRing({ sql: fakeSql, masterKey: MASTER_KEY, clock });
    const processB = new PgTrajectoryKeyRing({ sql: fakeSql, masterKey: MASTER_KEY, clock });

    const created = await processA.getOrCreateDek({ personId, dayKey: "2026-12-01" });
    expect(created).not.toBe("redacted");
    if (created === "redacted") throw new Error("expected DEK");

    await processA.shredPerson(personId);
    expect(deks.has(personId)).toBe(false);
    expect(tombstones.has(trajectoryTombstoneHash(personId))).toBe(true);

    // Process B (fresh process with empty in-memory cache) MUST refuse to resurrect key_version=1!
    expect(await processB.isShredded(personId)).toBe(true);
    expect(await processB.resolveDek(created.dekRef)).toBeUndefined();
    expect(await processB.getOrCreateDek({ personId, dayKey: "2026-12-02" })).toBe("redacted");
    expect(deks.has(personId)).toBe(false);
  });

  it("7. maskPii masks 9-digit hyphenated US SSNs as [REDACTED_SSN] while keeping 5-digit ZIPs", () => {
    expect(maskPii("My SSN is 123-45-6789 and I live in 10001.")).toBe(
      "My SSN is [REDACTED_SSN] and I live in 10001.",
    );
    expect(maskPii("SSN 987-65-4321 and email alice@example.com")).toBe(
      "SSN [REDACTED_SSN] and email [email]",
    );
    expect(maskPii("Unicode dash 123–45–6789")).toBe("Unicode dash [REDACTED_SSN]");
    expect(maskPii("My SSN is 123 45 6789 and I live in 10001.")).toBe(
      "My SSN is [REDACTED_SSN] and I live in 10001.",
    );
    expect(maskPii("SSN 987.65.4321")).toBe("SSN [REDACTED_SSN]");
    expect(maskPii("SSN 123-45 6789")).toBe("SSN [REDACTED_SSN]");
  });

  it("8. ReviewJudgeWorker: non-collapsing city scaling, immutable minor frontier lock, and non-terminal budget_reached recovery", async () => {
    // 8a. City scaling never collapses when explicit app cap or explicit per-city cap is configured
    const explicitAppLimits = reviewJudgeLimitsFromEnv({
      NETWORK_REVIEW_JUDGE_BUDGET_USD: "10",
      NETWORK_REVIEW_JUDGE_MAX_REQUESTS: "20",
    });
    const scaledApp = scaledReviewJudgeLimits(explicitAppLimits, 5);
    expect(scaledApp.requestLimit).toBe(20);
    expect(scaledApp.cityRequestLimit).toBe(20);

    const explicitCityLimits = reviewJudgeLimitsFromEnv({
      NETWORK_REVIEW_JUDGE_CITY_BUDGET_USD: "2",
      NETWORK_REVIEW_JUDGE_CITY_MAX_REQUESTS: "100",
    });
    const scaledCity = scaledReviewJudgeLimits(explicitCityLimits, 5);
    expect(scaledCity.budgetMicros).toBe(10_000_000);
    expect(scaledCity.requestLimit).toBe(500);
    expect(scaledCity.cityRequestLimit).toBe(100);

    // 8b. Immutable frontier-model lock on rubric === "minor"
    expect(isMinorRubricJudgeAllowed("minor", { reviewer: REVIEW_JUDGE_REVIEWER, model: "gpt-6-luna", provider: "surplus" })).toBe(true);
    expect(isMinorRubricJudgeAllowed("minor", { reviewer: REVIEW_JUDGE_REVIEWER, model: "gpt-6.1-sol", provider: "openai" })).toBe(true);
    expect(isMinorRubricJudgeAllowed("minor", { reviewer: REVIEW_JUDGE_REVIEWER, model: "qwen3-32b-open", provider: "self_hosted" })).toBe(false);
    expect(isMinorRubricJudgeAllowed("minor", { reviewer: REVIEW_JUDGE_REVIEWER, model: "qwen3-32b-open", provider: "surplus" })).toBe(false);
    expect(isMinorRubricJudgeAllowed("minor", { reviewer: REVIEW_JUDGE_REVIEWER, model: "gpt-6-luna", provider: "self_hosted" })).toBe(false);
    expect(isMinorRubricJudgeAllowed("adult", { reviewer: REVIEW_JUDGE_REVIEWER, model: "qwen3-32b-open", provider: "self_hosted" })).toBe(true);

    // 8c. Budget exhaustion does NOT permanently mark (oppId, revision, packetHash) as 'decided';
    // once budget is raised or UTC rolls over, the same packet is claimed and judged.
    const clock = new SimClock(Date.UTC(2026, 11, 1, 23, 50, 0));
    const cost = new CostLedger({ sink: new MemoryCostSink(), clock });
    const rows = new Map<string, { status: string; claims: number; lease_until: Date; reason: string | null; verdict: string | null; reviewer: string | null; model: string | null }>();
    let spentMicros = 5_000_000; // budget exhausted on day 1
    let judgeCalls = 0;
    const appliedJudgments: Array<{ oppId: string; verdict: string; reason: string }> = [];

    const packet: ReviewPacket = {
      app: "friendship",
      networkId: "friendship:nyc",
      oppId: "opp-budget-recovery",
      revision: 0,
      deadline: clock.now() + 2 * DAY,
      origin: "plan",
      kind: "group",
      category: "social",
      lane: "Friend",
      objective: "Coffee walk",
      score: 0.85,
      components: null,
      exploration: false,
      rubric: "adult",
      roster: [],
      ageFacts: { rosterHasMinor: false, youngest: 27, oldest: 29, codeChecks: [] },
      plan: null,
      probes: [],
      replacements: [],
      basePacketHash: "base-hash-1",
      packetHash: "pkt-hash-1",
    };

    const fakeTx = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join(" ").toLowerCase();
      if (q.includes("pg_advisory_xact_lock") || q.includes("set_config")) return [];
      if (q.includes("from network.cost_ledger") && q.includes("review_judge_reservations")) {
        return [{ micros: String(spentMicros) }];
      }
      if (q.includes("from network.review_judge_requests")) return [{ n: 0 }];
      if (q.includes("insert into network.review_judge_requests")) return [{ n: 1 }];
      if (q.includes("insert into network.review_judge_shard_buckets")) return [{ shard_id: 0, requests_used: 1, spent_micros: "12500" }];
      if (q.includes("update network.review_judge_shard_buckets")) return [];
      if (q.includes("insert into network.review_judge_reservations")) return [];
      if (q.includes("delete from network.review_judge_reservations")) return [];
      if (q.includes("from network.review_judge_reservations")) return [];
      if (q.includes("insert into network.staff_audit")) return [];
      if (q.includes("select status, claims, lease_until, reason from network.review_judgments")) {
        const key = `${values[2]}:${values[3]}:${values[4]}`;
        const r = rows.get(key);
        return r ? [r] : [];
      }
      if (q.includes("insert into network.review_judgments")) {
        const key = `${values[2]}:${values[3]}:${values[4]}`;
        const isDecided = q.includes("'decided'");
        if (isDecided) {
          rows.set(key, { status: "decided", claims: 0, lease_until: new Date(clock.now()), verdict: String(values[10]), reason: String(values[11]), model: null, reviewer: String(values[15]) });
          return [{ written: 1 }];
        }
        rows.set(key, { status: "running", claims: 1, lease_until: new Date(clock.now() + 180_000), verdict: null, reason: null, model: null, reviewer: null });
        return [{ taken: 1 }];
      }
      if (q.includes("update network.review_judgments set status = 'decided'")) {
        const key = `${values[9]}:${values[10]}:${values[11]}`;
        const r = rows.get(key);
        if (r && r.status === "running") {
          r.status = "decided";
          r.verdict = String(values[0]);
          r.reason = String(values[1]);
          r.model = values[3] ? String(values[3]) : null;
          r.reviewer = String(values[6]);
          return [{ written: 1 }];
        }
        return [];
      }
      if (q.includes("select opportunity_id, revision, packet_hash, base_packet_hash, rubric, verdict, reason, reviewer")) {
        const out = [];
        for (const [key, r] of rows) {
          if (r.status !== "decided") continue;
          const [oppId, rev, hash] = key.split(":");
          out.push({
            opportunity_id: oppId,
            revision: Number(rev),
            packet_hash: hash,
            base_packet_hash: packet.basePacketHash,
            rubric: packet.rubric,
            verdict: r.verdict,
            reason: r.reason,
            reviewer: r.reviewer,
          });
        }
        return out;
      }
      return [];
    }) as unknown as SQL;
    Object.assign(fakeTx, { array: (v: unknown[]) => v });

    const fakeRt = {
      id: "friendship:nyc",
      app: { id: "friendship" },
      net: { judgeReviewer: REVIEW_JUDGE_REVIEWER },
      readState: async <T>(fn: (n: any) => T) => fn({
        judgePackets: () => ({
          work: [{ packet, members: {}, packetClean: true, priorFlag: false }],
          close: [],
        }),
        safetyCases: () => [],
      }),
      unitOfWork: async () => undefined,
      scoped: async <T>(fn: (tx: SQL) => Promise<T>) => fn(fakeTx),
      reviewUnitOfWork: async (fn: (n: any) => void) => fn({
        recordJudgment: (j: { oppId: string; verdict: string; reason: string }) => appliedJudgments.push(j),
      }),
    } as any;

    const frontierJudge: ReviewJudge = {
      reviewer: REVIEW_JUDGE_REVIEWER,
      model: "gpt-6-luna",
      provider: "surplus",
      judge: async () => {
        judgeCalls++;
        return { verdict: "approve", reason: "none", explanation: "Clean fit.", model: "gpt-6-luna", promptVersion: REVIEW_JUDGE_PROMPT_VERSION };
      },
    };

    const worker = new ReviewJudgeWorker({
      clock,
      cost,
      judgeFor: () => frontierJudge,
      minorJudgeFor: () => frontierJudge,
      teenFacts: async () => ({ accountDays: 30, apps: ["friendship"], lineType: "mobile", firstReadingExact: true }),
      limits: { budgetMicros: 5_000_000, requestLimit: 400 },
      log: () => {},
    });

    // Tick 1: budget is exhausted -> MUST NOT mark 'decided' in review_judgments!
    await worker.run(fakeRt, new AbortController().signal);
    expect(judgeCalls).toBe(0);
    expect(rows.size).toBe(0);
    expect(appliedJudgments).toHaveLength(0);

    // Tick 2: UTC midnight rollover resets daily spend -> same packet is now claimed and approved!
    clock.advance(20 * 60_000);
    spentMicros = 0;
    await worker.run(fakeRt, new AbortController().signal);
    expect(judgeCalls).toBe(1);
    expect(appliedJudgments).toEqual([
      expect.objectContaining({ oppId: "opp-budget-recovery", verdict: "approve", reason: "none" }),
    ]);

    // 8d. Minor rubric refuses downgraded self-hosted judge without calling it
    let downgradedCalls = 0;
    const downgradedJudge: ReviewJudge = {
      reviewer: REVIEW_JUDGE_REVIEWER,
      model: "qwen3-32b-open",
      provider: "self_hosted",
      judge: async () => {
        downgradedCalls++;
        return { verdict: "approve", reason: "none", explanation: "Should never run", model: "qwen3-32b-open", promptVersion: REVIEW_JUDGE_PROMPT_VERSION };
      },
    };
    rows.clear();
    appliedJudgments.length = 0;
    const minorPacket: ReviewPacket = { ...packet, oppId: "opp-minor-lock", rubric: "minor", ageFacts: { rosterHasMinor: true, youngest: 15, oldest: 16, codeChecks: ["teen_age_rule"] } };
    const minorRt = {
      ...fakeRt,
      readState: async <T>(fn: (n: any) => T) => fn({
        judgePackets: () => ({
          work: [{ packet: minorPacket, members: {}, packetClean: true, priorFlag: false }],
          close: [],
        }),
        safetyCases: () => [],
      }),
    };
    const minorWorker = new ReviewJudgeWorker({
      clock,
      cost,
      judgeFor: () => downgradedJudge,
      minorJudgeFor: () => downgradedJudge,
      teenFacts: async () => ({ accountDays: 30, apps: ["friendship"], lineType: "mobile", firstReadingExact: true }),
      limits: { budgetMicros: 5_000_000, requestLimit: 400 },
      log: () => {},
    });
    await minorWorker.run(minorRt, new AbortController().signal);
    expect(downgradedCalls).toBe(0);
    expect(appliedJudgments).toEqual([
      expect.objectContaining({ oppId: "opp-minor-lock", verdict: "cannot_run", reason: "model_error" }),
    ]);
  });

  it("9. CostLedger: llmHooks has no concurrent closure race; recordPerMauCost & evaluateCashflowThrottle work across categories", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 2, 10, 0, 0));
    const sink = new MemoryCostSink();
    const ledger = new CostLedger({ sink, clock });

    // Concurrent calls on the same llmHooks instance: fallback on Call A must NOT bleed into Call B!
    const hooks = ledger.llmHooks("friendship", "review_judge");
    hooks.onFallback!({
      model: "gpt-6-luna",
      from: "api.surplusintelligence.ai",
      to: "api.openai.com",
      reason: "http 503",
      attempt: 0,
    });
    const baseResponse: ResponseInfo = {
      model: "gpt-6-luna",
      baseUrl: DEFAULT_SURPLUS_BASE_URL,
      status: 200,
      ok: true,
      latencyMs: 120,
      attempt: 0,
      regrows: 0,
      request: {},
      usage: { promptTokens: 100, completionTokens: 20, reasoningTokens: 0 },
      costMicro: 20,
      costKnown: true,
    };
    // Call B succeeded directly on Surplus with no fallback
    hooks.onResponse!(baseResponse);
    // Call A succeeded on OpenAI with call-scoped fallback metadata
    hooks.onResponse!({
      ...baseResponse,
      baseUrl: DEFAULT_OPENAI_BASE_URL,
      attempt: 1,
      fallback: { from: "api.surplusintelligence.ai", to: "api.openai.com" },
    });

    await new Promise(r => setTimeout(r, 10));
    const llmRows = [...sink.rows.values()].filter(r => r.kind === "llm");
    expect(llmRows).toHaveLength(2);
    const directRow = llmRows.find(r => r.provider === "api.surplusintelligence.ai");
    const fallbackRow = llmRows.find(r => r.provider === "api.openai.com");
    expect(directRow?.detail.fallbackCount).toBeUndefined();
    expect(fallbackRow?.detail.fallbackCount).toBe(1);
    expect(fallbackRow?.detail.fallbackFrom).toBe("api.surplusintelligence.ai");
    expect(fallbackRow?.detail.fallbackTo).toBe("api.openai.com");

    // Per-MAU metering across LLM, review judge, video avatar, compute, and multi-channel messaging
    for (const category of [
      "llm",
      "review_judge",
      "video_avatar",
      "compute",
      "messaging_sms",
      "messaging_whatsapp",
      "messaging_imessage",
      "messaging_email",
      "messaging_telegram",
    ] as const) {
      const snap = await recordPerMauCost(ledger, {
        app: "ntwrk",
        city: "NYC",
        category,
        provider: "test-provider",
        costUsd: 2.5,
        activeMau: 100,
      }, clock.now());
      expect(snap.city).toBe("nyc");
      expect(snap.costPerMauUsd).toBe(0.025);
    }

    // Cashflow throttling: normal -> conserve -> critical, minor safety ALWAYS exempt
    const normal = evaluateCashflowThrottle({
      dailySpendUsd: 20,
      dailyRevenueUsd: 100,
      activeMau: 1_000,
      treasuryBalanceUsd: 10_000,
    });
    expect(normal.mode).toBe("normal");
    expect(normal.throttleFactor).toBe(1);
    expect(normal.allowVideoAvatar).toBe(true);
    expect(normal.allowPaidCompute).toBe(true);
    expect(normal.allowMinorSafetyReviewJudge).toBe(true);

    const critical = evaluateCashflowThrottle({
      dailySpendUsd: 500,
      dailyRevenueUsd: 100,
      activeMau: 1_000,
      treasuryBalanceUsd: 1_200,
      categorySpendUsd: { video_avatar: 200 },
    });
    expect(critical.mode).toBe("critical");
    expect(critical.throttleFactor).toBe(0.15);
    expect(critical.allowVideoAvatar).toBe(false);
    expect(critical.allowPaidCompute).toBe(false);
    expect(critical.allowMinorSafetyReviewJudge).toBe(true);
  });

  it("10. Self-hosted LLM provider requires opt-in allowlist, prices open-weight models, and never downgrades frontierJudgeLLM", () => {
    expect(parseSelfHostedAllowlist("vllm.internal.example, *.evil.com, 169.254.169.254, gpu.example:8443")).toEqual(
      new Set(["vllm.internal.example", "gpu.example:8443"]),
    );

    // Unallowlisted self-hosted URL is rejected
    expect(
      resolveLlmBaseUrl("https://evil.example.com/v1", "", { PLATFORM_ENV: "production" }),
    ).toBe("");
    expect(
      endpointsFor("self_hosted", {
        PLATFORM_ENV: "production",
        SELF_HOSTED_LLM_BASE_URL: "https://evil.example.com/v1",
        SELF_HOSTED_LLM_API_KEY: "secret",
      }),
    ).toEqual([]);

    // Allowlisted HTTPS self-hosted URL is accepted
    expect(
      endpointsFor("self_hosted", {
        PLATFORM_ENV: "production",
        LLM_SELF_HOSTED_ALLOWLIST: "vllm.corp.example",
        SELF_HOSTED_LLM_BASE_URL: "https://vllm.corp.example/v1/",
        SELF_HOSTED_LLM_API_KEY: "sh-token",
      }),
    ).toEqual([{ baseUrl: "https://vllm.corp.example/v1", apiKey: "sh-token" }]);

    // Link-local metadata SSRF is always blocked even if placed in allowlist
    expect(
      resolveLlmBaseUrl("https://169.254.169.254/v1", "", {
        PLATFORM_ENV: "production",
        LLM_SELF_HOSTED_ALLOWLIST: "169.254.169.254",
      }),
    ).toBe("");

    // Pricing for self-hosted open-weight models
    expect(priceFor("qwen3-32b-open")).toEqual({ input: 0.04, cachedInput: 0.01, cacheWrite: 0.05, output: 0.12 });
    expect(isFrontierProvider("surplus")).toBe(true);
    expect(isFrontierProvider("openai")).toBe(true);
    expect(isFrontierProvider("self_hosted")).toBe(false);
    expect(isFrontierReviewModel("gpt-6-luna")).toBe(true);
    expect(isFrontierReviewModel("qwen3-32b-open")).toBe(false);

    // frontierJudgeLLM NEVER uses self_hosted or a non-frontier model
    const locked = frontierJudgeLLM({}, {
      JUDGE_PROVIDER: "self_hosted",
      JUDGE_MODEL: "qwen3-32b-open",
      LLM_SELF_HOSTED_ALLOWLIST: "vllm.corp.example",
      SELF_HOSTED_LLM_BASE_URL: "https://vllm.corp.example/v1",
      SELF_HOSTED_LLM_API_KEY: "sh-token",
      SURPLUS_API_KEY: "surplus-key",
    });
    expect(locked.cacheId).toContain(`"model":"${DEFAULT_MODEL}"`);
    expect(locked.cacheId).toContain(DEFAULT_SURPLUS_BASE_URL);
    expect(locked.cacheId).not.toContain("vllm.corp.example");
  });

  it("3. work-email underage/stop webhook persists minor_signal_at, suppresses member opt-out, and cancels open career opportunities", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 2, 15, 0, 0));
    const insertedMinorSignals: string[] = [];
    const stoppedCalls: Array<{ appId: string; personId: string; scope: string }> = [];
    const inboundCalls: Array<{ memberId: string; keyword?: string }> = [];
    const bounceCalls: string[] = [];
    const decideCalls: Array<{ oppId: string; decision: string }> = [];
    const optedOutSet = new Map<string, boolean>();
    const unitMinorSignals: Array<{ memberId: string; at: number }> = [];

    const memberId = "m_cand_1" as MemberId;
    const personId = "88888888-8888-4888-8888-888888888888";
    const opp = {
      id: "opp-career-1",
      stage: "review",
      participants: [memberId, "m_mgr_1" as MemberId],
      workIntro: {
        channel: "WarmEmail",
        candidateId: memberId,
        managerId: "m_mgr_1" as MemberId,
        emailSentAt: clock.now() - HOUR,
        emailBounced: false,
      },
    };
    const memberObj = { id: memberId, optedOut: false };
    const fakeNet = {
      opps: new Map([[opp.id, opp]]),
      memberList: () => [memberObj],
      onInbound: async (msg: { memberId: string; keyword?: string }) => {
        inboundCalls.push({ memberId: msg.memberId, keyword: msg.keyword });
        memberObj.optedOut = true;
      },
      recordWorkEmailBounce: (id: string) => {
        bounceCalls.push(id);
        return true;
      },
      decide: (oppId: string, decision: string) => {
        decideCalls.push({ oppId, decision });
        opp.stage = "closed";
        return { ok: true };
      },
    };
    const fakeRt = {
      id: "career:nyc",
      app: { id: "career" },
      unit: { minorSignals: unitMinorSignals, optOut: optedOutSet },
      emailOf: (id: string) => (id === memberId ? "teen@school.edu" : "mgr@company.com"),
      readState: async <T>(fn: (n: typeof fakeNet) => T) => fn(fakeNet),
      unitOfWork: async <T>(fn: (n: typeof fakeNet) => T | Promise<T>) => fn(fakeNet),
      scoped: async <T>(fn: (tx: SQL) => Promise<T>) =>
        fn((async () => [{ person_id: personId }]) as unknown as SQL),
    };
    const fakeSql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join(" ").toLowerCase();
      if (q.includes("insert into platform.person_minor_signals")) {
        insertedMinorSignals.push(String(values[0]));
      }
      return [];
    }) as unknown as SQL;

    const fakeService = {
      clock,
      sql: fakeSql,
      apps: { career: { id: "career" } },
      runtimes: new Map([["career:nyc", fakeRt]]),
      stopped: async (app: { id: string }, pid: string, scope: string) => {
        stoppedCalls.push({ appId: app.id, personId: pid, scope });
      },
    };

    const res = await NetworkService.prototype.recordWorkEmailSafetySignal.call(fakeService, {
      kind: "underage",
      oppId: "opp-career-1",
      email: "teen@school.edu",
      reason: "I am 16 and in high school",
    });

    expect(res.ok).toBe(true);
    expect(res.minorSignalPersisted).toBe(true);
    expect(res.suppressedMembers).toBe(1);
    expect(res.cancelledOpps).toBe(1);
    expect(insertedMinorSignals).toEqual([personId]);
    expect(stoppedCalls).toEqual([{ appId: "career", personId, scope: "global" }]);
    expect(inboundCalls).toEqual([{ memberId, keyword: "STOP" }]);
    expect(optedOutSet.get(memberId)).toBe(true);
    expect(unitMinorSignals).toHaveLength(1);
    expect(bounceCalls).toEqual(["opp-career-1"]);
    expect(decideCalls).toEqual([{ oppId: "opp-career-1", decision: "reject" }]);
  });

  it("4. proactiveColdStartFallbackTick strictly excludes accounts with minor_signal_at or age_conflict", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 2, 15, 0, 0));
    const queries: string[] = [];
    let fallbackCalled = 0;
    let hybridEventCreated = 0;
    let sourcingTicketCreated = 0;

    const fakeTx = (async (strings: TemplateStringsArray) => {
      const q = strings.join(" ").toLowerCase();
      queries.push(q);
      if (q.includes("from network.members m") && q.includes("platform.matching_ages")) {
        // Even if a row with minor_signal_at or age_conflict leaked past SQL, the TS loop MUST still drop it!
        return [
          {
            id: "m_minor_sig",
            person_id: "p1",
            age: 25,
            matching_age: 25,
            home_area: "Williamsburg",
            joined_at: new Date(clock.now() - 72 * HOUR),
            prefs: null,
            minor_signal_at: new Date(clock.now() - HOUR),
            age_conflict: false,
            banned: false,
            staff_held: false,
            report_held: false,
          },
          {
            id: "m_age_conflict",
            person_id: "p2",
            age: 26,
            matching_age: 26,
            home_area: "Williamsburg",
            joined_at: new Date(clock.now() - 72 * HOUR),
            prefs: null,
            minor_signal_at: null,
            age_conflict: true,
            banned: false,
            staff_held: false,
            report_held: false,
          },
        ];
      }
      return [];
    }) as unknown as SQL;

    const fakeRt = {
      id: "friendship:nyc",
      city: "nyc",
      app: { id: "friendship" },
      net: { opps: new Map() },
      scoped: async <T>(fn: (tx: SQL) => Promise<T>) => fn(fakeTx),
    };
    const fakeService = {
      clock,
      env: {},
      sql: fakeTx,
      externalFallbackEnabled: () => true,
      meetup: {
        listActiveVenues: async () => [],
        listMatchmakerPersonas: async () => [],
        listEligibleExternalProspects: async () => [],
        upsertExternalEvent: async () => { hybridEventCreated++; },
        upsertSourcingTicket: async () => { sourcingTicketCreated++; return { ok: true }; },
      },
      fallback: {
        estimateBestExternalRecScore: async () => { fallbackCalled++; return 700; },
        fetchRecommendations: async () => { fallbackCalled++; return undefined; },
      },
      emitSupplyGapSignal: async () => {},
    };

    const delivered = await NetworkService.prototype.proactiveColdStartFallbackTick.call(fakeService, fakeRt as any);
    expect(delivered).toBe(0);
    expect(fallbackCalled).toBe(0);
    expect(hybridEventCreated).toBe(0);
    expect(sourcingTicketCreated).toBe(0);
    expect(queries.some(q => q.includes("minor_signal_at is null") && q.includes("age_conflict"))).toBe(true);
  });

  it("11. Migration 0130 defines corp schema tables, constraints, tombstone table, 0128 GUC fallback, and marketing FORCE RLS", () => {
    const migrationPath = resolve(import.meta.dirname, "../../db/migrations/0130_corporation_and_hardening.sql");
    const sqlText = readFileSync(migrationPath, "utf8");
    const list = migrations();
    expect(list.some(m => m.id === "0130_corporation_and_hardening")).toBe(true);

    for (const table of [
      "analytics.trajectory_dek_tombstones",
      "corp.treasury_ledger",
      "corp.ownership_units",
      "corp.member_assembly_votes",
      "corp.sponsorship_deals",
      "corp.demand_offers",
      "corp.compute_batches",
      "corp.missions",
      "corp.video_sessions",
      "corp.evolution_proposals",
      "corp.flywheel_exports",
      "corp.cost_per_mau_daily",
    ]) {
      expect(sqlText, table).toContain(table);
    }
    expect(sqlText).toContain("k_size >= 25");
    expect(sqlText).toContain("epsilon_scaled <= 200");
    expect(sqlText).toContain("tier1_payout_cents = 0");
    expect(sqlText).toContain("minor_excluded = true");
    expect(sqlText).toContain("current_setting('app.app_id', true)");
    expect(sqlText).toContain("peon_external_referrals_peon_only");
    expect(sqlText).toContain("nspname = 'marketing'");
    expect(sqlText).toContain("force row level security");
  });

  it("12. MemoryTrajectoryKeyRing and PgTrajectoryKeyRing normalize personId case and whitespace across DEK lookup, AAD, and shredding", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 7, 17, 0, 0));
    const canonicalMemId = "88888888-8888-4888-8888-8888888888aa";
    const paddedUpperMemId = "  88888888-8888-4888-8888-8888888888AA  ";
    const otherId = "66666666-6666-4666-8666-666666666666";

    const kek = deriveMasterKek(MASTER_KEY);
    const rawDek = Buffer.alloc(32, 7);
    const wrappedDirect = wrapDek(rawDek, kek, paddedUpperMemId);
    expect(unwrapDek(wrappedDirect, kek, canonicalMemId).equals(rawDek)).toBe(true);
    expect(() => unwrapDek(wrappedDirect, kek, otherId)).toThrow();

    const wrapLegacyRawAad = (dek: Buffer, rawAad: string): Buffer => {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", kek, iv);
      cipher.setAAD(Buffer.from(rawAad, "utf8"));
      const encrypted = Buffer.concat([cipher.update(dek), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
    };

    const legacyPaddedDek = Buffer.alloc(32, 9);
    const legacyPaddedWrapped = wrapLegacyRawAad(legacyPaddedDek, paddedUpperMemId);
    expect(unwrapDek(legacyPaddedWrapped, kek, paddedUpperMemId).equals(legacyPaddedDek)).toBe(true);
    expect(() => unwrapDek(legacyPaddedWrapped, kek, otherId)).toThrow();

    const legacyUpperId = canonicalMemId.toUpperCase();
    const legacyUpperDek = Buffer.alloc(32, 11);
    const legacyUpperWrapped = wrapLegacyRawAad(legacyUpperDek, legacyUpperId);
    expect(unwrapDek(legacyUpperWrapped, kek, canonicalMemId).equals(legacyUpperDek)).toBe(true);
    expect(unwrapDek(legacyUpperWrapped, kek, paddedUpperMemId).equals(legacyUpperDek)).toBe(true);
    expect(() => unwrapDek(legacyUpperWrapped, kek, otherId)).toThrow();

    const memRing = new MemoryTrajectoryKeyRing(MASTER_KEY);
    const memCreated = await memRing.getOrCreateDek({ personId: paddedUpperMemId, dayKey: "2026-12-07" });
    expect(memCreated).not.toBe("redacted");
    if (memCreated === "redacted") throw new Error("expected DEK");
    expect(memCreated.dekRef).toBe(`person:${canonicalMemId}:v1`);

    const memLookup = await memRing.getOrCreateDek({ personId: canonicalMemId, dayKey: "2026-12-07" });
    expect(memLookup).not.toBe("redacted");
    if (memLookup === "redacted") throw new Error("expected DEK");
    expect(memLookup.dekRef).toBe(`person:${canonicalMemId}:v1`);
    expect(memLookup.key.equals(memCreated.key)).toBe(true);

    expect(memRing.hasPersonDek(canonicalMemId)).toBe(true);
    expect(memRing.hasPersonDek(paddedUpperMemId)).toBe(true);
    const memResolvedUpper = await memRing.resolveDek(`  person: ${paddedUpperMemId} :v1  `);
    expect(memResolvedUpper?.equals(memCreated.key)).toBe(true);

    const blobStore = new MemoryTrajectoryBlobStore();
    const manifestStore = new MemoryTrajectoryManifestStore();
    const writer = new BufferedTrajectoryWriter({
      blobStore,
      manifestStore,
      keyRing: memRing,
      clock,
      workerId: "w-norm",
      flushIntervalMs: 0,
    });
    writer.record({
      schemaVersion: 1,
      traceId: "trace-norm-1",
      spanId: "sp-norm-1",
      app: "ntwrk",
      city: "nyc",
      kind: "llm",
      name: "llm.chat_completions",
      startedAt: clock.now(),
      durationMs: 25,
      personId: paddedUpperMemId,
      status: "ok",
      payload: { note: "adult trajectory payload" },
    });
    await writer.flush();

    const beforeShred = await writer.readTrace("ntwrk", "trace-norm-1", { decrypt: true });
    expect(beforeShred).toHaveLength(1);
    expect(beforeShred[0]!.payloadState).toBe("decrypted");
    expect(beforeShred[0]!.dekRef).toBe(`person:${canonicalMemId}:v1`);
    expect(beforeShred[0]!.payload).toEqual({ note: "adult trajectory payload" });

    await memRing.shredPerson(canonicalMemId);
    expect(memRing.hasPersonDek(canonicalMemId)).toBe(false);
    expect(memRing.hasPersonDek(paddedUpperMemId)).toBe(false);
    expect(memRing.isShredded(canonicalMemId)).toBe(true);
    expect(memRing.isShredded(paddedUpperMemId)).toBe(true);
    expect(await memRing.resolveDek(memCreated.dekRef)).toBeUndefined();
    expect(await memRing.getOrCreateDek({ personId: paddedUpperMemId, dayKey: "2026-12-07" })).toBe("redacted");

    const afterShred = await writer.readTrace("ntwrk", "trace-norm-1", { decrypt: true });
    expect(afterShred).toHaveLength(1);
    expect(afterShred[0]!.payloadState).toBe("shredded");
    expect(afterShred[0]!.payload).toBeUndefined();

    const memBlankDek = await memRing.getOrCreateDek({ personId: "   ", dayKey: "2026-12-07" });
    expect(memBlankDek).not.toBe("redacted");
    if (memBlankDek === "redacted") throw new Error("expected system day key");
    expect(memBlankDek.dekRef).toBe("sys:2026-12-07");
    expect(memRing.hasPersonDek("   ")).toBe(false);
    await memRing.shredPerson("   ");
    expect(memRing.isShredded("   ")).toBe(false);
    expect(memRing.isShredded("")).toBe(false);
    expect(await memRing.resolveDek("person:   :v1")).toBeUndefined();
    expect(await memRing.resolveDek("sys:   ")).toBeUndefined();
    expect(await memRing.resolveDek(`person:${canonicalMemId}:v01`)).toBeUndefined();

    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const castPgUuid = (raw: unknown): string => {
      const text = String(raw);
      if (!uuidRegex.test(text)) {
        throw Object.assign(new Error(`invalid input syntax for type uuid: "${text}"`), { code: "22P02" });
      }
      return text.toLowerCase();
    };

    const pgDeks = new Map<string, { key_version: number; wrapped_dek: Uint8Array }>();
    const pgTombstones = new Set<string>();
    const pgSql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join(" ").toLowerCase();
      if (q.includes("insert into analytics.trajectory_dek_tombstones")) {
        pgTombstones.add(String(values[0]));
        return [];
      }
      if (q.includes("from analytics.trajectory_dek_tombstones")) {
        return pgTombstones.has(String(values[0])) ? [{ hit: 1 }] : [];
      }
      if (q.includes("delete from analytics.trajectory_deks")) {
        pgDeks.delete(castPgUuid(values[0]));
        return [];
      }
      if (q.includes("insert into analytics.trajectory_deks")) {
        const pid = castPgUuid(values[0]);
        const wrapped = values[1] as Uint8Array;
        if (!pgDeks.has(pid)) {
          pgDeks.set(pid, { key_version: 1, wrapped_dek: new Uint8Array(wrapped) });
          return [{ key_version: 1, wrapped_dek: new Uint8Array(wrapped) }];
        }
        return [];
      }
      if (q.includes("from analytics.trajectory_deks")) {
        const pid = castPgUuid(values[0]);
        const row = pgDeks.get(pid);
        if (!row) return [];
        if (values.length > 1 && Number(values[1]) !== row.key_version) return [];
        return [{ key_version: row.key_version, wrapped_dek: new Uint8Array(row.wrapped_dek) }];
      }
      return [];
    }) as unknown as SQL;

    const canonicalPgId = "99999999-9999-4999-8999-9999999999bb";
    const paddedUpperPgId = "  99999999-9999-4999-8999-9999999999BB  ";
    const pgA = new PgTrajectoryKeyRing({ sql: pgSql, masterKey: MASTER_KEY, clock });
    const pgB = new PgTrajectoryKeyRing({ sql: pgSql, masterKey: MASTER_KEY, clock });

    const pgCreated = await pgA.getOrCreateDek({ personId: paddedUpperPgId, dayKey: "2026-12-07" });
    expect(pgCreated).not.toBe("redacted");
    if (pgCreated === "redacted") throw new Error("expected PG DEK");
    expect(pgCreated.dekRef).toBe(`person:${canonicalPgId}:v1`);

    const pgLookupLower = await pgB.getOrCreateDek({ personId: canonicalPgId, dayKey: "2026-12-07" });
    expect(pgLookupLower).not.toBe("redacted");
    if (pgLookupLower === "redacted") throw new Error("expected PG DEK");
    expect(pgLookupLower.dekRef).toBe(`person:${canonicalPgId}:v1`);
    expect(pgLookupLower.key.equals(pgCreated.key)).toBe(true);

    const pgResolvedUpper = await pgB.resolveDek(`person:${paddedUpperPgId.trim()}:v1`);
    expect(pgResolvedUpper?.equals(pgCreated.key)).toBe(true);

    const legacyPgCanonicalId = "77777777-7777-4777-8777-7777777777cc";
    const legacyPgDek = Buffer.alloc(32, 13);
    pgDeks.set(legacyPgCanonicalId, {
      key_version: 1,
      wrapped_dek: wrapLegacyRawAad(legacyPgDek, legacyPgCanonicalId.toUpperCase()),
    });
    const pgLegacyLookup = await pgA.getOrCreateDek({ personId: legacyPgCanonicalId, dayKey: "2026-12-07" });
    expect(pgLegacyLookup).not.toBe("redacted");
    if (pgLegacyLookup === "redacted") throw new Error("expected legacy PG DEK");
    expect(pgLegacyLookup.key.equals(legacyPgDek)).toBe(true);
    expect((await pgB.resolveDek(`person:${legacyPgCanonicalId}:v1`))?.equals(legacyPgDek)).toBe(true);

    const legacyPgMixedId = "  77777777-7777-4777-8777-7777777777Dd  ";
    const legacyPgMixedDek = Buffer.alloc(32, 15);
    pgDeks.set(legacyPgMixedId.trim().toLowerCase(), {
      key_version: 1,
      wrapped_dek: wrapLegacyRawAad(legacyPgMixedDek, legacyPgMixedId),
    });
    const pgLegacyMixedLookup = await pgA.getOrCreateDek({ personId: legacyPgMixedId, dayKey: "2026-12-07" });
    expect(pgLegacyMixedLookup).not.toBe("redacted");
    if (pgLegacyMixedLookup === "redacted") throw new Error("expected legacy mixed PG DEK");
    expect(pgLegacyMixedLookup.key.equals(legacyPgMixedDek)).toBe(true);
    expect((await pgB.resolveDek(`person:${legacyPgMixedId}:v1`))?.equals(legacyPgMixedDek)).toBe(true);

    const pgBlankDek = await pgA.getOrCreateDek({ personId: "   ", dayKey: "2026-12-07" });
    expect(pgBlankDek).not.toBe("redacted");
    if (pgBlankDek === "redacted") throw new Error("expected system day key");
    expect(pgBlankDek.dekRef).toBe("sys:2026-12-07");

    await pgA.shredPerson("   ");
    expect(pgTombstones.size).toBe(0);
    expect(await pgB.isShredded("   ")).toBe(false);
    expect(await pgB.resolveDek("person:   :v1")).toBeUndefined();
    expect(await pgB.resolveDek("sys:   ")).toBeUndefined();

    await pgB.shredPerson(`  ${canonicalPgId.toUpperCase()}  `);
    expect(pgDeks.has(canonicalPgId)).toBe(false);
    expect(pgTombstones.has(trajectoryTombstoneHash(canonicalPgId))).toBe(true);
    expect(await pgA.isShredded(canonicalPgId)).toBe(true);
    expect(await pgA.isShredded(paddedUpperPgId)).toBe(true);
    expect(await pgA.resolveDek(pgCreated.dekRef)).toBeUndefined();
    expect(await pgA.getOrCreateDek({ personId: paddedUpperPgId, dayKey: "2026-12-07" })).toBe("redacted");
    expect(await pgB.getOrCreateDek({ personId: canonicalPgId, dayKey: "2026-12-07" })).toBe("redacted");

    await pgB.shredPerson(legacyPgCanonicalId);
    await pgB.shredPerson(legacyPgMixedId);
    expect(pgDeks.size).toBe(0);
    expect(await pgA.resolveDek(`person:${legacyPgCanonicalId}:v1`)).toBeUndefined();
    expect(await pgA.resolveDek(`person:${legacyPgMixedId}:v1`)).toBeUndefined();

    await writer.shutdown();
  });
});

describe("health backlog scope", () => {
  it("outboundWaiting counts this network's cities, not the whole app", async () => {
    // Simulated DB: 5 queued app-wide, 2 of them for members in this runtime's cities.
    const tx = async (strings: TemplateStringsArray) => {
      const q = strings.join(" ");
      if (q.includes("network.messages")) return [{ status: "queued", n: q.includes("home_city") ? 2 : 5 }];
      if (q.includes("capital_events")) return [{ n: 0 }];
      return [{ saved_at: new Date(0) }];
    };
    (tx as any).array = (values: unknown[]) => values;
    const fakeRt = {
      pg: { id: "love:nyc" }, id: "love:nyc", app: { id: "love" }, city: "nyc", cities: ["nyc"],
      host: { instance: "test" }, adapter: { name: "sms" }, matchingAllowed: true,
      retry: [], capital: { rejected: () => 0 }, net: { matchingEnabled: () => true },
      clock: new SimClock(Date.UTC(2026, 11, 2)), lastTick: null,
      sql: async () => [],
      scoped: async (fn: (t: typeof tx) => unknown) => fn(tx),
      loadState: async () => null,
    };
    const health = await (NetworkRuntime.prototype as any).health.call(fakeRt);
    expect(health.backlog.outboundWaiting).toBe(2);
  });
});

describe("work-email webhook response values", () => {
  it("underage webhook that matches nobody does not claim suppression", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 2, 15, 0, 0));
    const audits: Array<{ ok: boolean }> = [];
    const fakeService = {
      env: { PLATFORM_ENV: "dev" },
      clock,
      audit: { write: async (row: { ok: boolean }) => { audits.push(row); } },
      recordWorkEmailSafetySignal: async () => ({
        ok: false, suppressedMembers: 0, cancelledOpps: 0, minorSignalPersisted: false,
      }),
    };
    const req = new Request("https://example.test/webhooks/work-email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: "alias@example.com", text: "I am 17, please stop" }),
    });
    const res = await (NetworkService.prototype as any).workEmailWebhook.call(fakeService, req);
    const body = await res.json();
    expect(body.suppressed).toBe(false);
    expect(body.stopped).toBe(false);
    expect(audits[0]?.ok).toBe(false);
  });

  it("matched opportunity with no member does not claim suppression", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 2, 15, 0, 0));
    const audits: Array<{ ok: boolean }> = [];
    const fakeService = {
      env: { PLATFORM_ENV: "dev" },
      clock,
      audit: { write: async (row: { ok: boolean }) => { audits.push(row); } },
      recordWorkEmailSafetySignal: async () => ({
        ok: true, suppressedMembers: 0, cancelledOpps: 1, minorSignalPersisted: false,
      }),
    };
    const req = new Request("https://example.test/webhooks/work-email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: "alias@example.com", text: "I am 17, please stop" }),
    });
    const res = await (NetworkService.prototype as any).workEmailWebhook.call(fakeService, req);
    const body = await res.json();
    expect(body.suppressed).toBe(false);
    expect(body.stopped).toBe(false);
    expect(body.suppressedMembers).toBe(0);
    expect(audits[0]?.ok).toBe(true);
  });
});

describe("safety actions resolve the member's city runtime", () => {
  it("hold on a non-default-city member applies in their runtime; reports merge runtimes", async () => {
    const held: string[] = [];
    const mkRt = (id: string, city: string, members: string[], reports: unknown[]) => ({
      id, city, app: { id: "love" }, unit: {},
      readState: async (fn: (n: any) => unknown) => fn({ safetyReports: () => reports }),
      unitOfWork: async (fn: (n: any) => unknown) => fn({
        holdMember: (memberId: string) => {
          if (!members.includes(memberId)) return { ok: false, reason: "unknown_member" };
          held.push(`${id}:${memberId}`);
          return { ok: true };
        },
      }),
      scoped: async () => [],
    });
    const nyc = mkRt("love:nyc", "nyc", [], [{ id: "r-nyc", at: 1 }]);
    const la = mkRt("love:la", "la", ["m-la"], [{ id: "r-la", at: 2 }]);
    const fakeService = {
      runtimes: new Map([["love:nyc", nyc], ["love:la", la]]),
      runtimeOfMember: async () => la,
      personOfMember: async () => undefined,
      membersOfPerson: NetworkService.prototype["membersOfPerson" as never],
      audited: async (_rt: unknown, _u: unknown, _t: unknown, _d: unknown, fn: () => unknown) => fn(),
      clock: new SimClock(Date.UTC(2026, 11, 2)),
    };
    const user = { id: "staff-1", roles: ["safety@love"], grants: [{ role: "safety", app: "love" }], via: "token" };
    const res = await (NetworkService.prototype as any).hold.call(fakeService, user, nyc, "m-la", "credible report");
    expect(res.ok).toBe(true);
    expect(held).toEqual(["love:la:m-la"]);
    const reports = await (NetworkService.prototype as any).safetyReports.call(fakeService, nyc);
    expect(reports.map((r: { id: string }) => r.id).sort()).toEqual(["r-la", "r-nyc"]);
  });
});
