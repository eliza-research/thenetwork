import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DAY, HOUR, SimClock, type MemberId } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { BIAS_WINDOW_MS, biasReport, biasRows, type BiasMember, type BiasOpp } from "../service/bias.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { START } from "./mini.ts";

describe.skipIf(!pgAvailable)("weekly bias monitor hardening (Postgres)", () => {
  let url = "";
  let sql: SQL;
  let svc: NetworkService | undefined;

  beforeAll(async () => {
    url = await migratedDb("bias_hardening");
    sql = new SQL(url);
  });

  afterAll(async () => {
    await svc?.close().catch(() => {});
    if (sql) await sql.close();
    if (url) await dropDb(url);
  });

  test("preserves pipe-containing MemberIds in pairDates across NetworkService.weeklyBias", async () => {
    const t0 = START;
    const now = t0 + BIAS_WINDOW_MS;
    const clock = new SimClock(now);
    const ids: MemberId[] = ["usr|alpha", "partner", "usr", "alpha"];
    for (const id of ids) {
      await sql`insert into network.members (app_id, id, name, home_city, account_status, age, joined_at)
        values ('slop', ${id}, 'Adult Member', 'nyc', 'active', 29, ${new Date(t0)})`;
    }

    svc = new NetworkService({
      url,
      clock,
      instance: "bias-hardening-pipe",
      log: () => {},
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "slop:nyc" }],
      tokens: "admin:adm-tok",
      webhookSecret: "whsec_bias_hardening",
      network: { seed: 1 },
      photoStorage: null,
      notify: false,
      adapter: () => new DryRunAdapter(() => {}),
      reviewJudge: holdEveryItem.judge,
    });
    await svc.start();

    const rt = svc.runtimeFor("slop")!;
    await rt.unitOfWork(n => {
      const st = n.exportState();
      const baseOpp = (id: string, k: number) => ({
        id,
        origin: "engine",
        kind: "intro",
        category: "romance",
        objective: "a date",
        detail: "coffee",
        participants: ["usr|alpha", "partner"],
        alternates: [],
        primed: [],
        status: [["usr|alpha", "yes"], ["partner", "yes"]],
        explanations: {},
        stage: "done",
        deadline: t0 + 3 * DAY,
        createdAt: t0 + k * HOUR,
        meetingAt: t0 + (k + 24) * HOUR,
        score: 0.8,
        generator: "fixture",
        components: {
          fit: 0, mutualBenefit: 0, warmPath: 0, novelty: 0, timingFit: 0,
          activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0,
        },
        exploration: false,
        sameDay: false,
        contacted: ["usr|alpha", "partner"],
        reminded: [],
        feedbackFrom: [],
        tags: [],
        replacements: 0,
      });
      st.opps.push(baseOpp("opp_pipe_1", 1) as any, baseOpp("opp_pipe_2", 48) as any);
      n.importState(st);
    });

    const stored = await svc.weeklyBias(rt, true);
    expect(stored?.members).toBe(4);
    const months = BIAS_WINDOW_MS / (30.44 * DAY);
    expect(Math.round(stored!.report.overall.secondDates * 4 * months)).toBe(2);

    const [persisted] = await svc.biasReports(rt, 1);
    expect(persisted).toEqual(stored);

    await svc.close();
    svc = undefined;
  });
});

describe("weekly bias monitor hardening (pure)", () => {
  test("preserves pipe-containing MemberIds and prevents cross-pair delimiter collisions in biasRows", () => {
    const t0 = START;
    const now = t0 + BIAS_WINDOW_MS;
    const pipeMembers: BiasMember[] = ["usr|alpha", "partner", "usr", "alpha"].map(id => ({ id, age: 29, joinedAt: t0, tags: [] }));
    const repeatOpps: BiasOpp[] = [
      { participants: ["usr|alpha", "partner"], stage: "done", createdAt: t0 + HOUR, meetingAt: t0 + 2 * HOUR },
      { participants: ["usr|alpha", "partner"], stage: "done", createdAt: t0 + 3 * HOUR, meetingAt: t0 + 4 * HOUR },
    ];
    expect(biasRows(pipeMembers, repeatOpps, now).map(r => r.secondDates)).toEqual([1, 1, 0, 0]);

    const collisionMembers: BiasMember[] = ["a|b", "c", "a", "b|c"].map(id => ({ id, age: 29, joinedAt: t0, tags: [] }));
    const collisionOpps: BiasOpp[] = [
      { participants: ["a|b", "c"], stage: "done", createdAt: t0 + HOUR, meetingAt: t0 + 2 * HOUR },
      { participants: ["a", "b|c"], stage: "done", createdAt: t0 + 3 * HOUR, meetingAt: t0 + 4 * HOUR },
    ];
    expect(biasRows(collisionMembers, collisionOpps, now).map(r => r.secondDates)).toEqual([0, 0, 0, 0]);
  });

  test("ignores degenerate self-pair opportunities while deduplicating repeated participant slots in valid pairs", () => {
    const t0 = START;
    const now = t0 + BIAS_WINDOW_MS;
    const members: BiasMember[] = [
      { id: "solo", age: 30, joinedAt: t0, tags: [] },
      { id: "pair_a", age: 30, joinedAt: t0, tags: [] },
      { id: "pair_b", age: 30, joinedAt: t0, tags: [] },
      { id: "trio_c", age: 30, joinedAt: t0, tags: [] },
    ];
    const opps: BiasOpp[] = [
      { participants: ["solo", "solo"], stage: "done", createdAt: t0 + HOUR, meetingAt: t0 + 2 * HOUR },
      { participants: ["solo", "solo"], stage: "done", createdAt: t0 + 3 * HOUR, meetingAt: t0 + 4 * HOUR },
      { participants: ["solo", ""], stage: "done", createdAt: t0 + 5 * HOUR, meetingAt: t0 + 6 * HOUR },
      { participants: ["pair_a", "pair_b", ""], stage: "done", createdAt: t0 + 7 * HOUR, meetingAt: t0 + 8 * HOUR },
      { participants: ["pair_a", "pair_b", "pair_a"], stage: "done", createdAt: t0 + 9 * HOUR, meetingAt: t0 + 10 * HOUR },
      { participants: ["pair_a", "pair_b", "pair_b"], stage: "done", createdAt: t0 + 11 * HOUR, meetingAt: t0 + 12 * HOUR },
      { participants: ["pair_a", "pair_b", "trio_c"], stage: "done", createdAt: t0 + 13 * HOUR, meetingAt: t0 + 14 * HOUR },
    ];
    const rows = biasRows(members, opps, now);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ proposals: 0, dates: 0, secondDates: 0 });
    expect(rows[1]).toMatchObject({ proposals: 3, dates: 3, secondDates: 1 });
    expect(rows[2]).toMatchObject({ proposals: 3, dates: 3, secondDates: 1 });
    expect(rows[3]).toMatchObject({ proposals: 1, dates: 1, secondDates: 0 });
  });

  test("deduplicates repeated BiasMember IDs into one row per adult while failing closed on conflicting minor or null eligibility", () => {
    const t0 = START;
    const now = t0 + BIAS_WINDOW_MS;
    const ratedTags = ["appearance:face=0.20", "appearance:body=0.20", "appearance:overall=0.20", "appearance:conf=0.90"];
    const base: BiasMember[] = Array.from({ length: 7 }, (_, i) => ({
      id: `m_${i}`,
      age: 26,
      joinedAt: t0,
      tags: [`appearance:face=0.00`, `appearance:body=0.00`, `appearance:overall=${(-0.5 + i * 0.1).toFixed(2)}`, "appearance:conf=0.85"],
    }));
    const withDuplicates: BiasMember[] = [
      ...base,
      { id: "m_dup", age: 28, joinedAt: t0, tags: ratedTags },
      { id: "m_dup", age: 28, joinedAt: t0, tags: [] },
      { id: "m_conflict_minor", age: 28, joinedAt: t0, tags: [] },
      { id: "m_conflict_minor", age: 16, joinedAt: t0, tags: [] },
      { id: "m_conflict_null", age: 28, joinedAt: t0, tags: [] },
      { id: "m_conflict_null", age: null, joinedAt: t0, tags: [] },
    ];
    const opps: BiasOpp[] = [{ participants: ["m_dup", "m_0"], stage: "done", createdAt: t0 + HOUR, meetingAt: t0 + 2 * HOUR }];
    const report = biasReport("slop:nyc", "slop", withDuplicates, opps, now);
    expect(report.members).toBe(8);
    const rows = biasRows(withDuplicates, opps, now);
    expect(rows).toHaveLength(8);
    expect(rows.every(r => r.group !== "unrated")).toBe(true);
    expect(rows.reduce((sum, r) => sum + r.dates, 0)).toBe(2);
  });

  test("fails closed on conflicting, partial, or malformed appearance tags across duplicate BiasMember rows while keeping consistent ratings", () => {
    const t0 = START;
    const now = t0 + BIAS_WINDOW_MS;
    const cohort: BiasMember[] = [0.2, 0.4, 0.6, 0.8].map((score, i) => ({
      id: `cohort_${i}`,
      age: 27,
      joinedAt: t0,
      tags: ["appearance:face=0.50", "appearance:body=0.50", `appearance:overall=${score.toFixed(2)}`, "appearance:conf=0.90"],
    }));
    const fullHigh = ["appearance:face=1.00", "appearance:body=1.00", "appearance:overall=0.95", "appearance:conf=0.90"];
    const fullLow = ["appearance:face=0.10", "appearance:body=0.10", "appearance:overall=0.05", "appearance:conf=0.85"];

    for (const consistent of [
      [fullHigh, ["city:nyc"]],
      [["city:nyc"], fullHigh],
      [fullHigh, fullHigh],
    ] as const) {
      const rows = biasRows([
        ...cohort,
        { id: "dup_rated", age: 27, joinedAt: t0, tags: consistent[0] },
        { id: "dup_rated", age: 27, joinedAt: t0, tags: consistent[1] },
      ], [], now);
      expect(rows).toHaveLength(5);
      expect(rows[4]?.group).toBe("q5");
    }

    for (const badDuplicate of [
      [fullHigh, ["appearance:overall=-2.00"]],
      [["appearance:overall=-2.00"], fullHigh],
      [fullLow, fullHigh],
      [fullHigh, fullLow],
      [fullHigh, ["appearance:overall=invalid"]],
      [["appearance:overall=invalid"], fullHigh],
    ] as const) {
      const rows = biasRows([
        ...cohort,
        { id: "dup_rated", age: 27, joinedAt: t0, tags: badDuplicate[0] },
        { id: "dup_rated", age: 27, joinedAt: t0, tags: badDuplicate[1] },
      ], [], now);
      expect(rows).toHaveLength(5);
      expect(rows[4]?.group).toBe("unrated");
    }
  });

  test("fails closed on non-finite or non-positive observation windows and non-finite member ages or join timestamps", () => {
    const t0 = START;
    const now = t0 + BIAS_WINDOW_MS;
    const validMember: BiasMember = { id: "valid", age: 30, joinedAt: t0, tags: [] };
    const opps: BiasOpp[] = [{ participants: ["valid", "other"], stage: "done", createdAt: t0 + HOUR, meetingAt: t0 + 2 * HOUR }];

    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(biasRows([validMember], opps, badNow)).toEqual([]);
    }
    for (const badWindow of [0, -DAY, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(biasRows([validMember, { id: "inf_join", age: 30, joinedAt: Number.NEGATIVE_INFINITY, tags: [] }], opps, now, badWindow)).toEqual([]);
    }

    const malformedMembers: BiasMember[] = [
      { id: "inf_age", age: Number.POSITIVE_INFINITY, joinedAt: t0, tags: [] },
      { id: "nan_age", age: Number.NaN, joinedAt: t0, tags: [] },
      { id: "neg_inf_join", age: 30, joinedAt: Number.NEGATIVE_INFINITY, tags: [] },
      { id: "nan_join", age: 30, joinedAt: Number.NaN, tags: [] },
      { id: "", age: 30, joinedAt: t0, tags: [] },
    ];
    expect(biasRows(malformedMembers, opps, now)).toEqual([]);
  });
});
