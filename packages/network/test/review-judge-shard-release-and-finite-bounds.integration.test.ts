import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { REVIEW_JUDGE_PROMPT_VERSION, SIM_REVIEW_JUDGE, type ReviewPacket } from "../../engine/src/reviewJudge.ts";
import { dayOf } from "../service/cost.ts";
import {
  effectiveReviewShardCount,
  pickReviewJudgeShard,
  queryReviewJudgeShardUsage,
  reviewJudgeLimitsFromEnv,
  ReviewJudgeWorker,
  scaledReviewJudgeLimits,
} from "../service/review-judge.ts";
import type { NetworkRuntime } from "../service/runtime.ts";

let url: string;
let sql: SQL;

describe("review-judge finite shard bounds", () => {
  test("pickReviewJudgeShard, effectiveReviewShardCount, and scaledReviewJudgeLimits stay finite on NaN/non-finite inputs", () => {
    const shard = pickReviewJudgeShard("opp-nan", 1, Number.NaN);
    expect(Number.isInteger(shard)).toBe(true);
    expect(shard).toBeGreaterThanOrEqual(0);

    const effective = effectiveReviewShardCount(100, 1_000_000, 1_000, Number.NaN);
    expect(Number.isInteger(effective)).toBe(true);
    expect(effective).toBeGreaterThanOrEqual(1);

    const limits = reviewJudgeLimitsFromEnv({});
    const scaled = scaledReviewJudgeLimits(limits, Number.NaN, Number.NaN);
    expect(Number.isFinite(scaled.budgetMicros)).toBe(true);
    expect(Number.isFinite(scaled.requestLimit)).toBe(true);
    expect(Number.isFinite(scaled.cityRequestLimit)).toBe(true);
    expect(Number.isFinite(scaled.cityBudgetMicros)).toBe(true);
    expect(Number.isInteger(scaled.shardCount)).toBe(true);
    expect(scaled.shardCount).toBeGreaterThanOrEqual(1);
  });
});

describe.skipIf(!pgAvailable)("review-judge shard request quota rollback (Postgres)", () => {
  beforeAll(async () => {
    url = await migratedDb("review_judge_shard_release");
    sql = new SQL({ url, max: 4 });
  }, 60_000);

  afterAll(async () => {
    if (sql) await sql.end();
    if (url) await dropDb(url);
  });

  test("claim releases both shard requests_used and spent_micros when global daily slot insert hits contention", async () => {
    const now = Date.UTC(2026, 10, 20, 15, 0);
    const day = dayOf(now);
    const clock = new SimClock(now);
    const packet: ReviewPacket = {
      app: "friendship",
      oppId: "opp-slot-full",
      revision: 1,
      category: "friendship",
      kind: "pair",
      rubric: "adult",
      packetHash: "hash-slot-full",
      basePacketHash: "base-slot-full",
      deadline: now + 3_600_000,
      roster: [],
      ageFacts: { rosterHasMinor: false, unknownAges: 0, adultsOnly: true },
    } as unknown as ReviewPacket;

    // Seed review_judge_requests at n = 0 before claim's initial read? No: to trigger the `!slot.length`
    // race, pre-seed a conflicting running row so `taken` is empty (`on conflict do nothing`), which hits
    // the exact `!taken.length` rollback branch after `reserveReviewJudgeShard`!
    const worker = new ReviewJudgeWorker({
      clock,
      cost: {} as never,
      judgeFor: () => ({
        reviewer: SIM_REVIEW_JUDGE,
        judge: async () => ({ verdict: "approve", reason: "none", explanation: "ok", model: "simulated", promptVersion: REVIEW_JUDGE_PROMPT_VERSION }),
      }),
      teenFacts: async () => ({}) as never,
      limits: { budgetMicros: 5_000_000, requestLimit: 10, cityBudgetMicros: 5_000_000, cityRequestLimit: 10, shardCount: 4 },
      log: () => {},
    });

    const rt = {
      id: "friendship:nyc",
      app: { id: "friendship" },
      scoped: <T>(fn: (tx: SQL) => Promise<T>) => sql.begin(async tx => {
        await tx`select set_config('app.app_id', 'friendship', true)`;
        return fn(tx);
      }),
    } as unknown as NetworkRuntime;

    // Insert a concurrent row from another connection right when `on conflict do nothing` runs?
    // Even simpler: pre-insert `review_judge_requests` with `n = 10` (== requestLimit), while passing
    // `activeCities = 1` and a separate worker? No, `claim` reads `counter.n` first; instead wrap `tx`
    // to inject the concurrent row on the `review_judgments` insert, simulating a real race where two
    // workers read no row concurrently and the second loses `on conflict do nothing` (`!taken.length`).
    const claimed = await rt.scoped(async tx => {
      const wrappedTx = new Proxy(tx, {
        apply(target, thisArg, argArray) {
          const strings = argArray[0] as TemplateStringsArray | undefined;
          const text = strings ? strings.join(" ") : "";
          if (text.includes("insert into network.review_judgments") && text.includes("on conflict do nothing")) {
            return Promise.resolve([]);
          }
          return Reflect.apply(target as unknown as (...args: unknown[]) => unknown, thisArg, argArray);
        },
      });
      return (worker as unknown as {
        claim: (
          tx: SQL,
          rt: NetworkRuntime,
          item: { work: { packetClean: boolean; priorFlag: boolean; members: Record<string, string>; packet: ReviewPacket }; packet: ReviewPacket },
          providerReady: boolean,
          limits: { budgetMicros: number; requestLimit: number; cityRequestLimit: number; cityBudgetMicros: number; shardCount: number },
          activeCities: number,
          reservePerCall: number,
          reviewer: string,
        ) => Promise<unknown>;
      }).claim(
        wrappedTx,
        rt,
        { work: { packetClean: true, priorFlag: false, members: {}, packet }, packet },
        true,
        { budgetMicros: 5_000_000, requestLimit: 10, cityRequestLimit: 10, cityBudgetMicros: 5_000_000, shardCount: 4 },
        1,
        500_000,
        SIM_REVIEW_JUDGE,
      );
    });

    expect(claimed).toBeUndefined();
    const usage = await rt.scoped(tx => queryReviewJudgeShardUsage(tx, "friendship", "nyc", day));
    expect(usage.requestsUsed).toBe(0);
    expect(usage.spentMicros).toBe(0);
  });
});
