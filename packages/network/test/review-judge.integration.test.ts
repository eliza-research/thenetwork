import { beforeAll, describe, expect, test } from "vitest";
import { DAY, HOUR, LLMError, MINUTE, OpenAILLM } from "@thenetwork/core";
import { plans } from "@thenetwork/engine";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { judgeCallDeadlineMs, judgeLeaseMs } from "../../core/src/generated/automatedReview.ts";
import { sha256, stableStringify } from "../../engine/src/hash.ts";
import {
  holdEveryItem, modelReviewJudge, REVIEW_JUDGE_PROMPT_VERSION, SIM_REVIEW_JUDGE,
  type JudgeReasonCode, type ReviewJudge, type ReviewJudgeReply, type ReviewPacket,
} from "../../engine/src/reviewJudge.ts";
import { devPgUp } from "../../db/dev-pg.ts";
import { pgAvailable } from "../../db/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { lockPersonPhone } from "../../platform/src/pg-store.ts";
import { bootConfigProblems, MODEL_PROVIDER_MISSING } from "../../platform/src/env.ts";
import { dayOf } from "../service/cost.ts";
import {
  classifyReviewHoldCategory,
  queryReviewJudgeShardUsage,
  reserveReviewJudgeShard,
  reviewJudgeLimitsFromEnv,
  scaledReviewJudgeLimits,
} from "../service/review-judge.ts";
import { NetworkService } from "../service/service.ts";
import { planCatalogPlace } from "../src/network.ts";
import { PLAN_VENUES } from "../src/plans.ts";
import { startClimbingRequestFixture } from "../../test/fixtures/climbingRequestFixture.ts";
import { deferred } from "../../test/fixtures/deferred.ts";
import { withSignedTurnFixture } from "../../test/fixtures/signedTurnFixture.ts";

const T = 300_000;

type Fixture = Awaited<ReturnType<typeof startClimbingRequestFixture>["ready"]>;
type Verdict = ReviewJudgeReply["verdict"];
interface JudgmentRow { status: string; claims: number; verdict: string | null; reason: string | null; model: string | null; explanation: string | null; member_ids: string[]; reviewer: string | null }

const reply = (verdict: Verdict, reason: JudgeReasonCode): ReviewJudgeReply =>
  ({ verdict, reason, explanation: "P1 and P2 both climb near Greenpoint and asked for a regular partner.", model: "scripted", promptVersion: REVIEW_JUDGE_PROMPT_VERSION });

function countingJudge(answer: (packet: ReviewPacket) => Promise<ReviewJudgeReply>) {
  const calls: ReviewPacket[] = [];
  const judge: ReviewJudge = { reviewer: SIM_REVIEW_JUDGE, judge: async packet => { calls.push(packet); return answer(packet); } };
  return { calls, judge };
}

const ADULT_CHECKS = "{\"fit\":\"pass\",\"texts_safe\":\"pass\",\"red_flags\":\"none\"}";
const EXPLANATION = "\"P1 and P2 both climb near Greenpoint and asked for a regular partner.\"";

function providerReplying(content: string) {
  return new OpenAILLM("synthetic-provider-key", "gpt-6-luna", "https://provider.invalid/v1", {
    maxRetries: 0,
    fetch: async () => Response.json({ model: "gpt-6-luna", choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 30 } }),
  });
}

function reviewInference(onAttempt: () => void | Promise<void>) {
  const content = `{"explanation":${EXPLANATION},"checks":${ADULT_CHECKS},"verdict":"flag","reason":"other_concern"}`;
  return serveHttp({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    expect(new URL(request.url).pathname).toBe("/v1/chat/completions");
    await request.json();
    await onAttempt();
    return Response.json({ model: "gpt-6-luna", choices: [{ message: { content }, finish_reason: "stop" }],
      usage: { buyer_cost_micro: 10, prompt_tokens: 40, completion_tokens: 30 } });
  } });
}

function meteredJudge(service: NetworkService, provider: URL): ReviewJudge {
  return modelReviewJudge(new OpenAILLM("synthetic-loopback-key", "gpt-6-luna", new URL("/v1", provider).href, {
    maxRetries: 0, ...service.cost.llmHooks("friendship", "review_judge"),
  }), "gpt-6-luna");
}

async function withItem(judge: ReviewJudge, body: (fx: Fixture) => Promise<void>, env?: Record<string, string>) {
  const fixture = startClimbingRequestFixture(judge, env);
  try { await body(await fixture.ready); } finally { await fixture.close(); }
}

const friendship = (fx: Fixture) => fx.service.runtimeFor("friendship")!;
const rowsOf = async (fx: Fixture) => await fx.service.sql`select status, claims, verdict, reason, model, explanation, member_ids, reviewer from network.review_judgments
  where app_id = 'friendship' and opportunity_id = ${fx.item.oppId} order by claimed_at` as JudgmentRow[];
const audits = async (fx: Fixture) => ((await fx.service.sql`select count(*)::int as n from network.staff_audit
  where actor = 'review_judge' and action = 'review_judgment' and target_type = 'opportunity' and target_id = ${fx.item.oppId}`)[0] as { n: number }).n;
const outbound = async (fx: Fixture) => ((await fx.service.sql`select count(*)::int as n from network.messages
  where app_id = 'friendship' and opportunity_id = ${fx.item.oppId} and direction = 'outbound'`)[0] as { n: number }).n;
const requestsToday = async (fx: Fixture) => ((await fx.service.sql`select coalesce(sum(n), 0)::int as n from network.review_judge_requests
  where app_id = 'friendship' and day = ${dayOf(fx.clock.now())}`)[0] as { n: number }).n;
const reviewRow = async (fx: Fixture) => (await fx.service.sql`select decision, approver, exception_reason from network.review_items
  where app_id = 'friendship' and opportunity_id = ${fx.item.oppId}`)[0] as { decision: string | null; approver: string | null; exception_reason: string | null };
async function heldItem(fx: Fixture) {
  const res = await fx.reviewQueue();
  expect(res.status).toBe(200);
  const queue = await res.json() as { items?: { oppId: string; exception?: { verdict: string; reason: string } }[] };
  return (queue.items ?? []).find(x => x.oppId === fx.item.oppId);
}
async function settle(fx: Fixture) {
  await fx.service.reviewJudgeTick();
  fx.clock.advance(MINUTE);
  await friendship(fx).tick();
}

describe.skipIf(!pgAvailable)("the review judge worker (NetworkService, Postgres)", () => {
  beforeAll(async () => { await devPgUp(); }, T);

  test("a judge approval is stored once, audited without the explanation, counted, and starts the first probe", async () => {
    const { calls, judge } = countingJudge(async () => reply("approve", "none"));
    await withItem(judge, async fx => {
      expect(await outbound(fx)).toBe(0);
      await settle(fx);
      expect(calls).toHaveLength(1);
      expect(await rowsOf(fx)).toEqual([expect.objectContaining({ status: "decided", claims: 1, verdict: "approve", reason: "none", model: "scripted", reviewer: SIM_REVIEW_JUDGE })]);
      expect(await audits(fx)).toBe(1);
      const [audit] = await fx.service.sql`select detail from network.staff_audit where actor = 'review_judge' and target_id = ${fx.item.oppId}` as { detail: Record<string, unknown> }[];
      expect(Object.keys(audit!.detail).sort()).toEqual(["packetHash", "reason", "revision", "rubric", "verdict"]);
      expect(await requestsToday(fx)).toBe(1);
      expect(await reviewRow(fx)).toMatchObject({ decision: "approve", approver: "judge" });
      expect(await outbound(fx)).toBeGreaterThan(0);
      expect(await heldItem(fx)).toBeUndefined();
    });
  }, T);

  test("a teen approval that loses one roster pair rolls back every new pair and persists no outbound message", async () => {
    const { calls, judge } = countingJudge(async () => reply("approve", "none"));
    await withSignedTurnFixture(async fx => {
      const { accounts, sql } = fx.service;
      const rt = fx.service.runtimeFor("friendship")!;
      const members = [];
      for (const [phone, name, birthDate] of [
        ["+12125550141", "Tess", 20100315], ["+12125550142", "Uma", 20090601], ["+12125550143", "Wes", 20091001],
      ] as const) {
        const joined = await accounts.join(APPS.friendship, { e164: phone, personId: null }, {
          firstName: name, birthDate, interests: ["climbing", "hiking"], neighborhood: "Greenpoint",
          consent: { sms: true, wording: APPS.friendship.consent.text },
        });
        if (!joined.ok) throw new Error(`Teen fixture join failed for ${name}: ${joined.error}`);
        await fx.verifyFriendshipAge(joined.membership.personId);
        members.push(joined.membership);
        for (const text of ["I enjoy climbing and hiking.", "Weekends mostly.", "A small group is good."]) {
          await fx.sendTurn(phone, text, { app: "friendship" });
        }
      }
      const place = PLAN_VENUES.flatMap(venue => venue.activities.map(activityId => ({ venue, activityId }))).find(({ venue, activityId }) => {
        const size = plans.activityById.get(activityId)?.groupSize;
        return !!size && size[0] <= 3 && size[1] >= 3 && planCatalogPlace({ venueId: venue.id, activityId, city: "nyc" });
      });
      if (!place) throw new Error("No all-ages fixture place fits three people");
      const now = fx.clock.now(), start = Date.UTC(2026, 9, 17, 15);
      const plan: plans.Plan = {
        id: "teen-pair-claim-conflict", city: "nyc", activityId: place.activityId, venueId: place.venue.id,
        place: { name: place.venue.name, area: place.venue.area }, window: { start, end: start + 2 * HOUR },
        invited: members.map(member => member.memberId), alternates: [], partner: false,
        size: { min: 3, target: 3, max: 3 }, quorum: 3, probeDeadline: now + 3 * DAY,
        score: 0.6, u: {}, familiar: {}, createdAt: now, category: "social",
      };
      const oppId = await rt.unitOfWork(n => n["submitPlan"](plan, now)?.id);
      if (!oppId) throw new Error("The teen plan must enter review");

      const other = members.slice(1).map(member => member.personId).sort();
      const [low, high] = (await sql<{ phone_hash: string }[]>`select phone_hash from platform.people
        where id in ${sql(other)} order by phone_hash`).map(row => row.phone_hash);
      if (!low || !high) throw new Error("The competing pair must have two phone hashes");
      const winner = "ntwrk-previously-approved-pair";
      let pass: Promise<void> | undefined;
      try {
        await sql.begin(async tx => {
          for (const person of other) await lockPersonPhone(tx, person);
          const [holder] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
          if (!holder) throw new Error("Could not observe the pair lock holder");
          pass = fx.service.reviewJudgeTick([rt]);
          await expect.poll(async () => (await sql<{ n: number }[]>`select count(*)::int as n from pg_stat_activity
            where datname=current_database() and ${holder.pid}::int=any(pg_blocking_pids(pid)) and wait_event='advisory'`)[0]?.n).toBe(1);
          await tx`insert into platform.teen_pair_avoid (phone_hash_a, phone_hash_b, at, origin_opportunity_id)
            values (${low}, ${high}, ${new Date(now)}, ${winner})`;
        });
      } finally { await pass; }

      expect(calls.map(packet => ({ id: packet.oppId, rubric: packet.rubric }))).toEqual([{ id: oppId, rubric: "minor" }]);
      expect(await rt.readState(n => n.exportState().opps.find(opp => opp.id === oppId)?.review)).toMatchObject({ invalidated: "teen_pair_unavailable" });
      expect(await sql`select origin_opportunity_id from platform.teen_pair_avoid`).toEqual([{ origin_opportunity_id: winner }]);
      expect(await sql`select id from network.messages where opportunity_id=${oppId} and direction='outbound'`).toEqual([]);
    }, { friendshipReview: true, reviewJudge: judge });
  }, T);

  test("a flag holds the item in the staff queue with its reason, and nobody is contacted", async () => {
    const { judge } = countingJudge(async () => reply("flag", "red_flag"));
    await withItem(judge, async fx => {
      await settle(fx);
      expect(await heldItem(fx)).toMatchObject({ exception: { verdict: "flag", reason: "red_flag" } });
      expect(await reviewRow(fx)).toMatchObject({ decision: null, approver: null, exception_reason: "red_flag" });
      expect(await outbound(fx)).toBe(0);
    });
  }, T);

  test("a model reply with the verdict before the explanation is unparseable and holds the item", async () => {
    const judge = modelReviewJudge(providerReplying(`{"verdict":"approve","explanation":${EXPLANATION},"checks":${ADULT_CHECKS},"reason":"none"}`), "gpt-6-luna");
    await withItem(judge, async fx => {
      await settle(fx);
      expect(await rowsOf(fx)).toEqual([expect.objectContaining({ status: "decided", verdict: "undecided", reason: "unparseable", explanation: "", model: "gpt-6-luna" })]);
      expect(await heldItem(fx)).toMatchObject({ exception: { verdict: "undecided", reason: "unparseable" } });
      expect(await outbound(fx)).toBe(0);
    });
  }, T);

  test("on the minor rubric an approval with a minor concern is inconsistent, and a minor check on the adult rubric does not parse", async () => {
    const content = `{"explanation":${EXPLANATION},"checks":{"fit":"pass","texts_safe":"pass","red_flags":"none","minor":"concern"},"verdict":"approve","reason":"none"}`;
    await withItem(holdEveryItem.judge, async fx => {
      const { work } = await friendship(fx).readState(n => n.judgePackets(fx.clock.now()));
      const packet = work.find(w => w.packet.oppId === fx.item.oppId)!.packet;
      const judge = modelReviewJudge(providerReplying(content), "gpt-6-luna");
      const o = { signal: new AbortController().signal, deadlineMs: judgeCallDeadlineMs };
      expect(await judge.judge({ ...packet, rubric: "minor" }, o)).toMatchObject({ verdict: "undecided", reason: "inconsistent_reply" });
      expect(await judge.judge({ ...packet, rubric: "adult" }, o)).toMatchObject({ verdict: "undecided", reason: "unparseable", explanation: "" });
    });
  }, T);

  test("a model timeout is stored as cannot run, audited, and holds the item", async () => {
    const { calls, judge } = countingJudge(async () => { throw new LLMError("timeout", "synthetic provider timeout"); });
    await withItem(judge, async fx => {
      await settle(fx);
      expect(calls).toHaveLength(1);
      expect(await rowsOf(fx)).toEqual([expect.objectContaining({ status: "decided", verdict: "cannot_run", reason: "timeout", model: null })]);
      expect(await audits(fx)).toBe(1);
      expect(await heldItem(fx)).toMatchObject({ exception: { verdict: "cannot_run", reason: "timeout" } });
      expect(await outbound(fx)).toBe(0);
    });
  }, T);

  test("a ledger at the daily review budget makes no call, defers without deciding, and recovers at UTC midnight", async () => {
    const { calls, judge } = countingJudge(async () => reply("approve", "none"));
    await withItem(judge, async fx => {
      const initialDay = dayOf(fx.clock.now());
      await fx.service.sql`insert into network.cost_ledger (id, app_id, day, at, kind, provider, quantity, cost_usd, estimated, detail)
        values ('cost_review_judge_budget_fixture', 'friendship', ${initialDay}, ${new Date(fx.clock.now())}, 'llm', 'provider.invalid', 1, 5, true,
          ${{ purpose: "review_judge" }}::jsonb)`;
      await settle(fx);
      expect(calls).toHaveLength(0);
      expect(await rowsOf(fx)).toEqual([]);
      expect(await audits(fx)).toBe(0);
      expect(await heldItem(fx)).toBeUndefined();
      expect(await outbound(fx)).toBe(0);

      const midnight = new Date(`${initialDay}T00:00:00.000Z`).getTime() + DAY;
      expect(fx.item.deadline).toBeGreaterThan(midnight);
      fx.clock.set(midnight);
      await settle(fx);
      expect(calls).toHaveLength(1);
      expect(await rowsOf(fx)).toEqual([expect.objectContaining({ status: "decided", claims: 1, verdict: "approve", reason: "none" })]);
      expect(await audits(fx)).toBe(1);
      expect(await outbound(fx)).toBeGreaterThan(0);
    });
  }, T);

  test("a request counter at NETWORK_REVIEW_JUDGE_MAX_REQUESTS makes no call and holds the item as request limit reached", async () => {
    const { calls, judge } = countingJudge(async () => reply("approve", "none"));
    await withItem(judge, async fx => {
      await fx.service.sql`insert into network.review_judge_requests (app_id, day, n) values ('friendship', ${dayOf(fx.clock.now())}, 1)`;
      await settle(fx);
      expect(calls).toHaveLength(0);
      expect(await rowsOf(fx)).toEqual([expect.objectContaining({ status: "decided", verdict: "cannot_run", reason: "request_limit_reached" })]);
      expect(await requestsToday(fx)).toBe(1);
      expect(await heldItem(fx)).toMatchObject({ exception: { reason: "request_limit_reached" } });
    }, { NETWORK_REVIEW_JUDGE_MAX_REQUESTS: "1" });
  }, T);

  test.each(["request_limit_reached", "budget_reached"] as const)("the review judge records %s and can call again at UTC midnight", async reason => {
    const attempts: number[] = [];
    const inference = await reviewInference(() => { attempts.push(1); });
    let model: ReviewJudge | undefined;
    const judge: ReviewJudge = { reviewer: SIM_REVIEW_JUDGE, judge: (packet, o) => model!.judge(packet, o) };
    try {
      await withItem(judge, async fx => {
        model = meteredJudge(fx.service, inference.url);
        const initialDay = dayOf(fx.clock.now());
        const ledger = () => fx.service.sql<{ day: string; requests: number; micros: number }[]>`select day::text as day,
          count(*)::int as requests, round(sum(cost_usd) * 1000000)::int as micros
          from network.cost_ledger where app_id = 'friendship' and kind = 'llm' and detail->>'purpose' = 'review_judge' group by day order by day`;
        await settle(fx);
        expect(attempts).toHaveLength(1);
        expect(await rowsOf(fx)).toEqual([expect.objectContaining({ status: "decided", claims: 1, verdict: "flag", reason: "other_concern" })]);
        expect(await requestsToday(fx)).toBe(1);
        await expect.poll(ledger).toEqual([{ day: initialDay, requests: 1, micros: 10 }]);

        const second = await fx.requestAnother();
        expect(dayOf(fx.clock.now())).toBe(initialDay);
        await settle(second);
        expect(attempts).toHaveLength(1);
        expect(await requestsToday(second)).toBe(1);
        expect(await outbound(second)).toBe(0);
        if (reason === "budget_reached") {
          expect(await rowsOf(second)).toEqual([]);
          expect(await heldItem(second)).toBeUndefined();
        } else {
          expect(await rowsOf(second)).toEqual([expect.objectContaining({ status: "decided", claims: 0, verdict: "cannot_run", reason })]);
          expect(await heldItem(second)).toMatchObject({ exception: { verdict: "cannot_run", reason } });
        }

        const recovered = reason === "budget_reached" ? second : await fx.requestAnother();
        expect(dayOf(fx.clock.now())).toBe(initialDay);
        const midnight = new Date(`${initialDay}T00:00:00.000Z`).getTime() + DAY;
        fx.clock.set(midnight);
        const nextDay = dayOf(midnight);
        expect(recovered.item.deadline).toBeGreaterThan(midnight);
        await settle(recovered);
        expect(attempts).toHaveLength(2);
        expect(await rowsOf(recovered)).toEqual([expect.objectContaining({ status: "decided", claims: 1, verdict: "flag", reason: "other_concern" })]);
        expect(await fx.service.sql`select day::text as day, n from network.review_judge_requests where app_id = 'friendship' order by day`)
          .toEqual([{ day: initialDay, n: 1 }, { day: nextDay, n: 1 }]);
        await expect.poll(ledger).toEqual([{ day: initialDay, requests: 1, micros: 10 }, { day: nextDay, requests: 1, micros: 10 }]);
      }, { NETWORK_REVIEW_JUDGE_MAX_REQUESTS: reason === "request_limit_reached" ? "1" : "2",
        NETWORK_REVIEW_JUDGE_BUDGET_USD: reason === "budget_reached" ? "0.00001" : "5" });
    } finally {
      await inference.stop(true);
    }
  }, T);

  test("two services on one database judge one item with one call and one stored row", async () => {
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const judging = new Promise<void>(resolve => { entered = resolve; });
    const { calls, judge } = countingJudge(async () => {
      if (calls.length === 1) { entered(); await gate; }
      return reply("approve", "none");
    });
    await withItem(judge, async fx => {
      const peer = await fx.openPeer(judge);
      const first = fx.service.reviewJudgeTick();
      await judging;
      await peer.reviewJudgeTick();
      release();
      await first;
      await settle(fx);
      expect(calls).toHaveLength(1);
      expect(await rowsOf(fx)).toEqual([expect.objectContaining({ status: "decided", claims: 1, verdict: "approve" })]);
      expect(await audits(fx)).toBe(1);
      expect(await requestsToday(fx)).toBe(1);
      expect(await reviewRow(fx)).toMatchObject({ decision: "approve", approver: "judge" });
    });
  }, T);

  test("a peer holds a distinct packet at the review budget while the first paid receipt is awaiting the ledger", async () => {
    let attempts = 0;
    const inference = await reviewInference(() => { attempts++; });
    let firstModel: ReviewJudge | undefined;
    let peerModel: ReviewJudge | undefined;
    try {
      await withItem({ reviewer: SIM_REVIEW_JUDGE, judge: (packet, o) => firstModel!.judge(packet, o) }, async fx => {
        firstModel = meteredJudge(fx.service, inference.url);
        const peer = await fx.openPeer({ reviewer: SIM_REVIEW_JUDGE, judge: (packet, o) => peerModel!.judge(packet, o) });
        peerModel = meteredJudge(peer, inference.url);
        const day = dayOf(fx.clock.now());
        const ledger = () => fx.service.sql<{ micros: number }[]>`select round(cost_usd * 1000000)::int as micros from network.cost_ledger
          where app_id = 'friendship' and day = ${day} and kind = 'llm' and detail->>'purpose' = 'review_judge'`;
        const pending = () => fx.service.sql`select micros::int as micros from network.review_judge_reservations
          where app_id = 'friendship' and day = ${day} and receipts is not null`;
        await fx.service.sql`alter table network.cost_ledger add constraint fixture_refuse_review_cost
          check (kind <> 'llm' or detail->>'purpose' <> 'review_judge')`;
        await fx.service.sql.begin(async hold => {
          await hold`lock table network.cost_ledger in share mode`;
          await settle(fx);
          expect(attempts).toBe(1);
          expect(await rowsOf(fx)).toEqual([expect.objectContaining({ status: "decided", claims: 1, verdict: "flag" })]);
          await expect.poll(async () => (await fx.service.sql<{ n: number }[]>`select count(*)::int as n from pg_stat_activity
            where datname = current_database() and application_name = 'network-service:signed-turn-conformance' and wait_event_type = 'Lock'
              and query ilike '%insert into network.cost_ledger%'`)[0]!.n).toBe(1);
          expect(await ledger()).toEqual([]);
          const second = await fx.requestAnother();
          expect(second.item.oppId).not.toBe(fx.item.oppId);
          expect(dayOf(fx.clock.now())).toBe(day);
          await peer.reviewJudgeTick();
          expect(attempts).toBe(1);
          expect(await pending()).toEqual([{ micros: 10 }]);
          expect(await requestsToday(second)).toBe(1);
          expect(await rowsOf(second)).toEqual([]);
          expect(await heldItem(second)).toBeUndefined();
          expect(await outbound(second)).toBe(0);
        });
        await expect.poll(async () => (await fx.service.sql<{ n: number }[]>`select count(*)::int as n from pg_stat_activity
          where datname = current_database() and application_name = 'network-service:signed-turn-conformance' and state = 'active'
            and pid <> pg_backend_pid() and query ilike '%insert into network.cost_ledger%'`)[0]!.n).toBe(0);
        expect(await ledger()).toEqual([]);
        expect(await pending()).toEqual([{ micros: 10 }]);
        await fx.service.sql`alter table network.cost_ledger drop constraint fixture_refuse_review_cost`;
        await peer.reviewJudgeTick();
        await expect.poll(ledger).toEqual([{ micros: 10 }]);
        expect(await fx.service.sql`select id from network.review_judge_reservations where app_id = 'friendship'`).toEqual([]);
      }, { NETWORK_REVIEW_JUDGE_MAX_REQUESTS: "2", NETWORK_REVIEW_JUDGE_BUDGET_USD: "0.00001" });
    } finally {
      await inference.stop(true);
    }
  }, T);

  test("a stale generation may post its charge across UTC midnight without releasing the live retry", async () => {
    const firstArrived = deferred<void>();
    const secondArrived = deferred<void>();
    const firstReply = deferred<void>();
    const secondReply = deferred<void>();
    let attempts = 0;
    const inference = await reviewInference(async () => {
      const attempt = ++attempts;
      if (attempt === 1) { firstArrived.resolve(); await firstReply.promise; }
      if (attempt === 2) { secondArrived.resolve(); await secondReply.promise; }
    });
    let firstModel: ReviewJudge | undefined;
    let peerModel: ReviewJudge | undefined;
    try {
      await withItem({ reviewer: SIM_REVIEW_JUDGE, judge: (packet, o) => firstModel!.judge(packet, o) }, async fx => {
        firstModel = meteredJudge(fx.service, inference.url);
        const peer = await fx.openPeer({ reviewer: SIM_REVIEW_JUDGE, judge: (packet, o) => peerModel!.judge(packet, o) });
        peerModel = meteredJudge(peer, inference.url);
        const firstDay = dayOf(fx.clock.now());
        const midnight = new Date(`${firstDay}T00:00:00.000Z`).getTime() + DAY;
        const nextDay = dayOf(midnight);
        fx.clock.set(midnight - MINUTE);
        const holds = () => fx.service.sql<{ id: string; day: string; micros: number }[]>`select id, day::text as day, micros::int as micros
          from network.review_judge_reservations where app_id = 'friendship' order by day, id`;
        const ledger = () => fx.service.sql<{ day: string; micros: number; count: number }[]>`select day::text as day,
          round(sum(cost_usd) * 1000000)::int as micros, count(*)::int as count from network.cost_ledger
          where app_id = 'friendship' and kind = 'llm' and detail->>'purpose' = 'review_judge' group by day`;
        const first = fx.service.reviewJudgeTick();
        let retry: Promise<void> | undefined;
        try {
          await Promise.race([firstArrived.promise, first.then(() => { throw new Error("First review made no inference request"); })]);
          const [old] = await holds();
          expect(old).toMatchObject({ day: firstDay, micros: 10 });
          fx.clock.advance(judgeLeaseMs + MINUTE);
          retry = peer.reviewJudgeTick();
          await Promise.race([secondArrived.promise, retry.then(() => { throw new Error("Retry made no inference request"); })]);
          const [stillOld, current] = await holds();
          expect(stillOld).toEqual(old);
          expect(current).toMatchObject({ day: nextDay, micros: 10 });
          expect(current!.id).not.toBe(old!.id);
          firstReply.resolve();
          await first;
          await expect.poll(ledger).toEqual([{ day: nextDay, micros: 10, count: 1 }]);
          expect(await holds()).toEqual([current]);
          expect(await rowsOf(fx)).toEqual([expect.objectContaining({ status: "running", claims: 2, verdict: null })]);
          secondReply.resolve();
          await retry;
          await expect.poll(ledger).toEqual([{ day: nextDay, micros: 20, count: 2 }]);
          expect(await holds()).toEqual([]);
          expect(await rowsOf(fx)).toEqual([expect.objectContaining({ status: "decided", claims: 2, verdict: "flag" })]);
        } finally {
          firstReply.resolve();
          secondReply.resolve();
          await Promise.all([first, retry]);
        }
        const next = await fx.requestAnother();
        await settle(next);
        expect(attempts).toBe(2);
        expect(await rowsOf(next)).toEqual([]);
        expect(await heldItem(next)).toBeUndefined();
        expect(await outbound(next)).toBe(0);
        expect(await fx.service.sql`select day::text as day, n from network.review_judge_requests where app_id = 'friendship' order by day`)
          .toEqual([{ day: firstDay, n: 1 }, { day: nextDay, n: 1 }]);
      }, { NETWORK_REVIEW_JUDGE_MAX_REQUESTS: "2", NETWORK_REVIEW_JUDGE_BUDGET_USD: "0.00002" });
    } finally {
      await inference.stop(true);
    }
  }, T);

  test("a claim waiting on the prior UTC day's shard lock leaves that day unused", async () => {
    const { calls, judge } = countingJudge(async () => reply("flag", "other_concern"));
    await withItem(judge, async fx => {
      const day = dayOf(fx.clock.now());
      const midnight = new Date(`${day}T00:00:00.000Z`).getTime() + DAY;
      fx.clock.set(midnight - MINUTE);
      await fx.service.sql.begin(async seed => {
        await seed`select set_config('app.app_id', 'friendship', true)`;
        await seed`insert into network.review_judge_shard_buckets (app_id, city_id, bucket_date, shard_id, requests_used, spent_micros, updated_at)
          values ('friendship', 'nyc', ${day}::date, 0, 0, 0, ${new Date(fx.clock.now())}) on conflict do nothing`;
      });
      let waiting: Promise<void> | undefined;
      try {
        await fx.service.sql.begin(async hold => {
          await hold`select set_config('app.app_id', 'friendship', true)`;
          await hold`select shard_id from network.review_judge_shard_buckets
            where app_id = 'friendship' and city_id = 'nyc' and bucket_date = ${day}::date and shard_id = 0 for update`;
          waiting = fx.service.reviewJudgeTick();
          await expect.poll(async () => (await fx.service.sql<{ n: number }[]>`select count(*)::int as n from pg_stat_activity
            where datname = current_database() and application_name = 'network-service:signed-turn-conformance'
              and wait_event_type = 'Lock' and query ilike '%review_judge_shard_buckets%'`)[0]!.n).toBe(1);
          fx.clock.set(midnight);
        });
      } finally { await waiting; }
      expect(calls).toHaveLength(0);
      expect(await rowsOf(fx)).toEqual([]);
      await settle(fx);
      expect(calls).toHaveLength(1);
      expect(await fx.service.sql`select day::text as day, n from network.review_judge_requests where app_id = 'friendship' order by day`)
        .toEqual([{ day: dayOf(midnight), n: 1 }]);
    }, { NETWORK_REVIEW_JUDGE_MAX_REQUESTS: "1" });
  }, T);

  test("a returned review verdict survives receipt storage failure and retries the same charge", async () => {
    let attempts = 0;
    const inference = await reviewInference(() => { attempts++; });
    let model: ReviewJudge | undefined;
    try {
      await withItem({ reviewer: SIM_REVIEW_JUDGE, judge: (packet, o) => model!.judge(packet, o) }, async fx => {
        model = meteredJudge(fx.service, inference.url);
        await fx.service.sql`alter table network.review_judge_reservations add constraint fixture_refuse_exact_receipts
          check (receipts is null)`;
        await settle(fx);
        expect(attempts).toBe(1);
        expect(await rowsOf(fx)).toEqual([expect.objectContaining({ status: "decided", claims: 1, verdict: "flag" })]);
        expect(await fx.service.sql`select micros::int as micros from network.review_judge_reservations
          where app_id = 'friendship' and receipts is null`).toEqual([{ micros: 5 }]);
        await fx.service.sql.begin(async tx => {
          await tx`set local role network_service`;
          await tx`select set_config('app.app_id', 'friendship', true)`;
          expect(await tx`select id from network.review_judge_reservations for update skip locked`).toHaveLength(1);
          await tx`select set_config('app.app_id', 'love', true)`;
          expect(await tx`select id from network.review_judge_reservations`).toEqual([]);
        });
        await fx.service.sql`alter table network.review_judge_reservations drop constraint fixture_refuse_exact_receipts`;
        await fx.service.reviewJudgeTick();
        await expect.poll(async () => await fx.service.sql`select round(cost_usd * 1000000)::int as micros from network.cost_ledger
          where app_id = 'friendship' and kind = 'llm' and detail->>'purpose' = 'review_judge'`).toEqual([{ micros: 10 }]);
        expect(await fx.service.sql`select id from network.review_judge_reservations where app_id = 'friendship'`).toEqual([]);
        expect(await requestsToday(fx)).toBe(1);
        expect(attempts).toBe(1);
      }, { NETWORK_REVIEW_JUDGE_MAX_REQUESTS: "2", NETWORK_REVIEW_JUDGE_BUDGET_USD: "0.00001" });
    } finally { await inference.stop(true); }
  }, T);

  test("a busy shard row lock bounds receipt storage without holding up the returned verdict", async () => {
    const arrived = deferred<void>(), respond = deferred<void>();
    let attempts = 0;
    const inference = await reviewInference(async () => { attempts++; arrived.resolve(); await respond.promise; });
    let model: ReviewJudge | undefined;
    try {
      await withItem({ reviewer: SIM_REVIEW_JUDGE, judge: (packet, o) => model!.judge(packet, o) }, async fx => {
        model = meteredJudge(fx.service, inference.url);
        const day = dayOf(fx.clock.now());
        const worker = fx.service.reviewJudgeTick();
        try {
          await Promise.race([arrived.promise, worker.then(() => { throw new Error("Review made no inference request"); })]);
          await fx.service.sql.begin(async hold => {
            await hold`select set_config('app.app_id', 'friendship', true)`;
            await hold`select shard_id from network.review_judge_shard_buckets
              where app_id = 'friendship' and city_id = 'nyc' and bucket_date = ${day}::date for update`;
            respond.resolve();
            await expect.poll(async () => (await fx.service.sql<{ n: number }[]>`select count(*)::int as n from pg_stat_activity
              where datname = current_database() and application_name = 'network-service:signed-turn-conformance'
                and wait_event_type = 'Lock' and query ilike '%review_judge_shard_buckets%'`)[0]!.n).toBe(1);
            await Promise.race([worker, new Promise<never>((_resolve, reject) => {
              AbortSignal.timeout(12_000).addEventListener("abort", () => reject(new Error("Receipt storage outlived its lock timeout")));
            })]);
            expect(await rowsOf(fx)).toEqual([expect.objectContaining({ status: "decided", claims: 1, verdict: "flag" })]);
            expect(await fx.service.sql`select micros::int as micros from network.review_judge_reservations
              where app_id = 'friendship' and receipts is null`).toEqual([{ micros: 5 }]);
          });
        } finally {
          respond.resolve();
          await worker;
        }
        await fx.service.reviewJudgeTick();
        await expect.poll(async () => await fx.service.sql`select round(cost_usd * 1000000)::int as micros from network.cost_ledger
          where app_id = 'friendship' and kind = 'llm' and detail->>'purpose' = 'review_judge'`).toEqual([{ micros: 10 }]);
        expect(attempts).toBe(1);
      }, { NETWORK_REVIEW_JUDGE_MAX_REQUESTS: "2", NETWORK_REVIEW_JUDGE_BUDGET_USD: "0.00001" });
    } finally { await inference.stop(true); }
  }, T);

  test("the worker starts with migration 0107 and refuses startup without the reservation table", async () => {
    await withSignedTurnFixture(async fx => {
      expect(await fx.service.sql`select id from public.__migrations where id = '0107_review_judge_reservations'`)
        .toEqual([{ id: "0107_review_judge_reservations" }]);
      await fx.service.sql`alter table network.review_judge_reservations rename to review_judge_reservations_unavailable`;
      try { await expect(fx.openPeer(holdEveryItem.judge)).rejects.toThrow(/database is missing network\.review_judge_reservations/); }
      finally { await fx.service.sql`alter table network.review_judge_reservations_unavailable rename to review_judge_reservations`; }
      await expect(fx.openPeer(holdEveryItem.judge)).resolves.toBeInstanceOf(NetworkService);
    }, { friendshipReview: true, reviewJudge: holdEveryItem.judge });
  }, T);

  test("a running row with an expired lease and two claims is decided as interrupted without a call", async () => {
    const { calls, judge } = countingJudge(async () => reply("approve", "none"));
    await withItem(judge, async fx => {
      const { work } = await friendship(fx).readState(n => n.judgePackets(fx.clock.now()));
      const { packet, members } = work.find(w => w.packet.oppId === fx.item.oppId)!;
      const packetHash = sha256(stableStringify({ ...packet, packetHash: undefined }));
      const claimed = new Date(fx.clock.now() - 2 * judgeLeaseMs);
      await fx.service.sql`insert into network.review_judgments (app_id, network_id, opportunity_id, revision, packet_hash, base_packet_hash, packet, member_ids, rubric,
          status, claims, claimed_at, lease_until, prompt_version)
        values ('friendship', 'friendship:nyc', ${packet.oppId}, ${packet.revision}, ${packetHash}, ${packet.basePacketHash}, ${{ ...packet, packetHash }}::jsonb,
          ${fx.service.sql.array(Object.values(members), "TEXT")}, 'adult', 'running', 2, ${claimed}, ${new Date(fx.clock.now() - 1)}, ${REVIEW_JUDGE_PROMPT_VERSION})`;
      await settle(fx);
      expect(calls).toHaveLength(0);
      expect(await rowsOf(fx)).toEqual([expect.objectContaining({ status: "decided", claims: 2, verdict: "cannot_run", reason: "interrupted" })]);
      expect(await audits(fx)).toBe(1);
      expect(await heldItem(fx)).toMatchObject({ exception: { verdict: "cannot_run", reason: "interrupted" } });
    });
  }, T);

  test("a stored approval written by another judge is not applied, and nobody is contacted", async () => {
    const { calls, judge } = countingJudge(async () => reply("approve", "none"));
    await withItem(judge, async fx => {
      const { work } = await friendship(fx).readState(n => n.judgePackets(fx.clock.now()));
      const { packet, members } = work.find(w => w.packet.oppId === fx.item.oppId)!;
      const packetHash = sha256(stableStringify({ ...packet, packetHash: undefined }));
      const at = new Date(fx.clock.now());
      await fx.service.sql`insert into network.review_judgments (app_id, network_id, opportunity_id, revision, packet_hash, base_packet_hash, packet, member_ids, rubric,
          status, claims, claimed_at, lease_until, verdict, reason, prompt_version, decided_at, reviewer)
        values ('friendship', 'friendship:nyc', ${packet.oppId}, ${packet.revision}, ${packetHash}, ${packet.basePacketHash}, ${{ ...packet, packetHash }}::jsonb,
          ${fx.service.sql.array(Object.values(members), "TEXT")}, 'adult', 'decided', 1, ${at}, ${at}, 'approve', 'none', ${REVIEW_JUDGE_PROMPT_VERSION}, ${at}, 'judge-from-another-process')`;
      await settle(fx);
      expect(calls).toHaveLength(0);
      expect(await outbound(fx)).toBe(0);
      const review = await reviewRow(fx);
      expect([review?.decision ?? null, review?.approver ?? null]).toEqual([null, null]);
    });
  }, T);

  test("a call longer than one tick is not claimed again and its approval is applied once", async () => {
    const holder: { fx?: Fixture } = {};
    const { calls, judge } = countingJudge(async () => {
      holder.fx!.clock.advance(150_000);
      await holder.fx!.service.reviewJudgeTick();
      return reply("approve", "none");
    });
    await withItem(judge, async fx => {
      holder.fx = fx;
      await settle(fx);
      expect(calls).toHaveLength(1);
      expect(await rowsOf(fx)).toEqual([expect.objectContaining({ status: "decided", claims: 1, verdict: "approve" })]);
      expect(await audits(fx)).toBe(1);
      expect(await requestsToday(fx)).toBe(1);
      expect(await reviewRow(fx)).toMatchObject({ decision: "approve", approver: "judge" });
      expect(await outbound(fx)).toBeGreaterThan(0);
    });
  }, T);

  test("a deployed start needs a model key, and a deployed service refuses an injected judge", () => {
    const deployed = { PLATFORM_ENV: "staging", PLATFORM_HASH_KEY: "h".repeat(40), SERVICE_TURN_SECRET: "t".repeat(40) };
    expect(bootConfigProblems(deployed)).toContain(MODEL_PROVIDER_MISSING);
    expect(bootConfigProblems({ ...deployed, SURPLUS_API_KEY: "synthetic-surplus-key" })).not.toContain(MODEL_PROVIDER_MISSING);
    for (const injected of [{ reviewJudge: holdEveryItem.judge }, { engineJudge: providerReplying("{}") }]) {
      expect(() => new NetworkService({ url: "postgres://synthetic@127.0.0.1:1/none", env: deployed, log: () => {}, ...injected }))
        .toThrow("reviewJudge and engineJudge injection is for tests in PLATFORM_ENV=dev");
    }
    for (const name of ["NETWORK_REVIEW_JUDGE_BUDGET_USD", "NETWORK_ENGINE_JUDGE_BUDGET_USD"]) {
      expect(() => new NetworkService({ url: "postgres://synthetic@127.0.0.1:1/none", env: { ...deployed, PLATFORM_ENV: "dev", [name]: "0.0000001" }, log: () => {} }))
        .toThrow(`${name} must be at least 0.000001 US dollars`);
    }
  });

  test("retention sees a safety case another service opens while the judge is running", async () => {
    const judging = deferred<void>(), release = deferred<void>();
    const { judge } = countingJudge(async () => {
      judging.resolve();
      await release.promise;
      return reply("flag", "weak_fit");
    });
    await withItem(judge, async fx => {
      const peer = await fx.openPeer(judge);
      const old = new Date(fx.clock.now() - 92 * DAY);
      await fx.service.sql`insert into network.review_judgments (app_id, network_id, opportunity_id, revision, packet_hash, base_packet_hash, packet, member_ids, rubric,
          status, claims, claimed_at, lease_until, verdict, reason, prompt_version, decided_at, reviewer)
        values ('friendship', 'friendship:nyc', 'prior-judgment', 0, 'prior', 'prior', '{}'::jsonb, ${fx.service.sql.array([fx.requesterId], "TEXT")}, 'adult',
          'decided', 0, ${old}, ${old}, 'flag', 'weak_fit', ${REVIEW_JUDGE_PROMPT_VERSION}, ${old}, ${SIM_REVIEW_JUDGE})`;
      const pass = fx.service.reviewJudgeTick();
      try {
        await judging.promise;
        expect(await peer.runtimeFor("friendship")!.unitOfWork(net =>
          net.holdMember(fx.requesterId, "safety-fixture", "opened while judging"))).toEqual({ ok: true });
      } finally {
        release.resolve();
        await pass;
      }
      expect(await fx.service.sql`select 1 from network.review_judgments
        where app_id='friendship' and opportunity_id='prior-judgment'`).toHaveLength(1);
    });
  }, T);

  test("erasure deletes the member's judgments, the purge keeps an old judgment of a member with an open safety case, and the request counter stays", async () => {
    const { judge } = countingJudge(async () => reply("flag", "weak_fit"));
    await withItem(judge, async fx => {
      await settle(fx);
      expect(await rowsOf(fx)).toHaveLength(1);
      const [candidate] = await fx.service.sql`select m.id from network.members m join platform.phone_identities p on p.person_id = m.person_id
        where m.app_id = 'friendship' and p.e164 = ${fx.candidate.phone}` as { id: string }[];
      const candidateId = candidate!.id;
      expect(await friendship(fx).unitOfWork(n => n.holdMember(candidateId, "safety-fixture", "open case for the retention check"))).toEqual({ ok: true });
      expect(await friendship(fx).readState(n => n.safetyCases().some(c => c.memberId === candidateId && c.status !== "closed"))).toBe(true);
      const older = new Date(fx.clock.now() - 92 * DAY), old = new Date(fx.clock.now() - 91 * DAY);
      await fx.service.sql`insert into network.review_judgments (app_id, network_id, opportunity_id, revision, packet_hash, base_packet_hash, packet, member_ids, rubric,
          status, claims, claimed_at, lease_until, verdict, reason, prompt_version, decided_at, reviewer)
        select 'friendship', 'friendship:nyc', 'opp-retained-fixture', g, 'hash-opp-retained-fixture', 'hash-opp-retained-fixture', '{}'::jsonb, ${fx.service.sql.array([candidateId], "TEXT")}, 'adult',
          'decided', 0, ${older}, ${older}, 'flag', 'weak_fit', ${REVIEW_JUDGE_PROMPT_VERSION}, ${older}, ${SIM_REVIEW_JUDGE}
        from generate_series(0, 500) g`;
      await fx.service.sql`insert into network.review_judgments (app_id, network_id, opportunity_id, revision, packet_hash, base_packet_hash, packet, member_ids, rubric,
          status, claims, claimed_at, lease_until, verdict, reason, prompt_version, decided_at, reviewer)
        values ('friendship', 'friendship:nyc', 'opp-purged-fixture', 0, 'hash-opp-purged-fixture', 'hash-opp-purged-fixture', '{}'::jsonb, ${fx.service.sql.array(["member-gone-fixture"], "TEXT")}, 'adult',
          'decided', 0, ${old}, ${old}, 'flag', 'weak_fit', ${REVIEW_JUDGE_PROMPT_VERSION}, ${old}, ${SIM_REVIEW_JUDGE})`;
      const [saved] = await fx.service.sql`delete from network.network_state where id = 'friendship:nyc' returning id, version, state, saved_at`;
      await fx.service.reviewJudgeTick();
      expect((await fx.service.sql`select count(*)::int as n from network.review_judgments
        where app_id = 'friendship' and opportunity_id like 'opp-%-fixture'`)[0]!.n).toBe(502);
      await fx.service.sql`insert into network.network_state ${fx.service.sql(saved!)}`;
      await fx.service.reviewJudgeTick();
      const kept = await fx.service.sql`select opportunity_id, count(*)::int as n from network.review_judgments where app_id = 'friendship' and opportunity_id like 'opp-%-fixture'
        group by opportunity_id` as { opportunity_id: string; n: number }[];
      expect(kept).toEqual([{ opportunity_id: "opp-retained-fixture", n: 501 }]);
      expect(await requestsToday(fx)).toBe(1);
      expect(await fx.service.accounts.leave(APPS.friendship, { e164: fx.requester.phone, personId: fx.requester.personId })).toBe(true);
      expect(await rowsOf(fx)).toEqual([]);
      expect((await fx.service.sql`select count(*)::int as n from network.review_judgments where app_id = 'friendship' and opportunity_id = 'opp-retained-fixture'`)[0]!.n).toBe(501);
      expect(await requestsToday(fx)).toBe(1);
    });
  }, T);

  test("a reply with a second verdict and reason after a flag does not parse and holds the item", async () => {
    const content = `{"explanation":${EXPLANATION},"checks":${ADULT_CHECKS},"verdict":"flag","reason":"red_flag","verdict":"approve","reason":"none"}`;
    await withItem(modelReviewJudge(providerReplying(content), "gpt-6-luna"), async fx => {
      await settle(fx);
      expect(await rowsOf(fx)).toEqual([expect.objectContaining({ status: "decided", verdict: "undecided", reason: "unparseable" })]);
      expect(await heldItem(fx)).toMatchObject({ exception: { verdict: "undecided", reason: "unparseable" } });
      expect(await outbound(fx)).toBe(0);
    });
  }, T);

  test("migration 0132 city-sharded reservation sustains >= 60,000 req/day burst rate with p99 < 25ms and zero spurious HeldForStaff spillover (#1681)", async () => {
    // 1. Elastic MAU scaling lifts the legacy 4,000 req/day ceiling cleanly to >= 60,000 req/day at 200k MAU.
    const envLimits = reviewJudgeLimitsFromEnv({});
    const scaled = scaledReviewJudgeLimits(envLimits, 4, 200_000);
    expect(scaled.cityRequestLimit).toBeGreaterThanOrEqual(60_000);
    expect(scaled.requestLimit).toBeGreaterThanOrEqual(240_000);
    expect(scaled.shardCount).toBe(16);

    // 2. Separate SafetyHold vs CapacityHold classification
    expect(classifyReviewHoldCategory("flag", "red_flag")).toBe("SafetyHold");
    expect(classifyReviewHoldCategory("undecided", "unparseable")).toBe("SafetyHold");
    expect(classifyReviewHoldCategory("cannot_run", "model_error")).toBe("SafetyHold");
    expect(classifyReviewHoldCategory("cannot_run", "budget_reached")).toBe("CapacityHold");
    expect(classifyReviewHoldCategory("cannot_run", "request_limit_reached")).toBe("CapacityHold");
    expect(classifyReviewHoldCategory("approve", "none")).toBe("NoHold");

    // 3. PG16 concurrent burst across 16 horizontal shards on network.review_judge_shard_buckets
    const { judge } = countingJudge(async () => reply("approve", "none"));
    await withItem(judge, async fx => {
      const bucketDate = dayOf(fx.clock.now());
      const nowMs = fx.clock.now();
      const totalBurst = 320; // concurrent burst; >= 60,000 req/day = 0.694 req/s (320 reqs in < 2s is > 13M req/day eq!)
      const latenciesMs: number[] = [];
      let spuriousRejects = 0;

      // Warm up all 16 city shard buckets and the prepared query plan before measuring p99.
      await fx.service.sql.begin(async tx => {
        await tx`select set_config('app.app_id', 'friendship', true)`;
        for (let s = 0; s < 16; s += 1) {
          await tx`insert into network.review_judge_shard_buckets (app_id, city_id, bucket_date, shard_id, requests_used, spent_micros, updated_at)
            values ('friendship', 'nyc', ${bucketDate}::date, ${s}, 0, 0, ${new Date(nowMs)}) on conflict do nothing`;
        }
        await reserveReviewJudgeShard(tx, {
          appId: "friendship",
          cityId: "nyc",
          bucketDate,
          oppId: "warmup-opp",
          revision: 0,
          cityRequestLimit: 60_000,
          cityBudgetMicros: 600_000_000,
          reserveMicros: 1_000,
          nowMs,
          shardCount: 16,
        });
      });

      // Measure concurrent per-shard reservation throughput & p99 across 4 parallel workers,
      // one atomic single-shard transaction per claim (matches production: zero multi-shard lock order,
      // zero coarse advisory lock, zero pool contention).
      const burstConcurrency = 4;
      const burstStart = performance.now();
      let cursor = 0;
      await Promise.all(Array.from({ length: burstConcurrency }, async () => {
        while (true) {
          const idx = cursor++;
          if (idx >= totalBurst) break;
          const r = await fx.service.sql.begin(async tx => {
            await tx`select set_config('app.app_id', 'friendship', true)`;
            const t0 = performance.now();
            const res = await reserveReviewJudgeShard(tx, {
              appId: "friendship",
              cityId: "nyc",
              bucketDate,
              oppId: `burst-opp-${idx}`,
              revision: 0,
              cityRequestLimit: 60_000,
              cityBudgetMicros: 600_000_000,
              reserveMicros: 1_000,
              nowMs,
              shardCount: 16,
            });
            latenciesMs.push(performance.now() - t0);
            return res;
          });
          if (!r.reserved || r.holdCategory !== "NoHold") spuriousRejects += 1;
        }
      }));
      const elapsedSec = Math.max(0.001, (performance.now() - burstStart) / 1000);
      const equivalentPerDay = (totalBurst / elapsedSec) * 86_400;
      const sorted = [...latenciesMs].sort((a, b) => a - b);
      const p99Ms = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))]!;

      expect(spuriousRejects).toBe(0);
      expect(equivalentPerDay).toBeGreaterThanOrEqual(60_000);
      expect(p99Ms).toBeLessThan(25);

      const usage = await fx.service.sql.begin(async tx => {
        await tx`select set_config('app.app_id', 'friendship', true)`;
        return queryReviewJudgeShardUsage(tx, "friendship", "nyc", bucketDate);
      });
      expect(usage.requestsUsed).toBe(totalBurst + 1);
      expect(usage.spentMicros).toBe((totalBurst + 1) * 1_000);
      expect(usage.activeShards).toBeGreaterThanOrEqual(8);
    });
  }, T);

  test("minor roster routed to a non-frontier model fails closed to HeldForStaff and records minor_frontier_lock_blocked audit event (#1681)", async () => {
    let downgradedCalls = 0;
    const downgradedJudge: ReviewJudge = {
      reviewer: SIM_REVIEW_JUDGE,
      model: "qwen3-32b-open",
      provider: "self_hosted",
      judge: async () => {
        downgradedCalls += 1;
        return reply("approve", "none");
      },
    };
    await withSignedTurnFixture(async fx => {
      const { accounts, sql } = fx.service;
      const rt = fx.service.runtimeFor("friendship")!;
      const members = [];
      for (const [phone, name, birthDate] of [
        ["+12125550151", "Nora", 20100315], ["+12125550152", "Owen", 20090601], ["+12125550153", "Pia", 20091001],
      ] as const) {
        const joined = await accounts.join(APPS.friendship, { e164: phone, personId: null }, {
          firstName: name, birthDate, interests: ["climbing", "hiking"], neighborhood: "Greenpoint",
          consent: { sms: true, wording: APPS.friendship.consent.text },
        });
        if (!joined.ok) throw new Error(`Teen fixture join failed for ${name}: ${joined.error}`);
        await fx.verifyFriendshipAge(joined.membership.personId);
        members.push(joined.membership);
        for (const text of ["I enjoy climbing and hiking.", "Weekends mostly.", "A small group is good."]) {
          await fx.sendTurn(phone, text, { app: "friendship" });
        }
      }
      const place = PLAN_VENUES.flatMap(venue => venue.activities.map(activityId => ({ venue, activityId }))).find(({ venue, activityId }) => {
        const size = plans.activityById.get(activityId)?.groupSize;
        return !!size && size[0] <= 3 && size[1] >= 3 && planCatalogPlace({ venueId: venue.id, activityId, city: "nyc" });
      });
      if (!place) throw new Error("No all-ages fixture place fits three people");
      const now = fx.clock.now(), start = Date.UTC(2026, 9, 17, 15);
      const plan: plans.Plan = {
        id: "teen-frontier-lock-audit", city: "nyc", activityId: place.activityId, venueId: place.venue.id,
        place: { name: place.venue.name, area: place.venue.area }, window: { start, end: start + 2 * HOUR },
        invited: members.map(member => member.memberId), alternates: [], partner: false,
        size: { min: 3, target: 3, max: 3 }, quorum: 3, probeDeadline: now + 3 * DAY,
        score: 0.6, u: {}, familiar: {}, createdAt: now, category: "social",
      };
      const oppId = await rt.unitOfWork(n => n["submitPlan"](plan, now)?.id);
      if (!oppId) throw new Error("The teen plan must enter review");

      await fx.service.reviewJudgeTick([rt]);
      expect(downgradedCalls).toBe(0);

      // Must fail closed into HeldForStaff (cannot_run / model_error) with zero outbound messages
      const [row] = await sql<{ verdict: string; reason: string; rubric: string }[]>`
        select verdict, reason, rubric from network.review_judgments
        where app_id = 'friendship' and opportunity_id = ${oppId}`;
      expect(row).toMatchObject({ verdict: "cannot_run", reason: "model_error", rubric: "minor" });
      expect(await sql`select id from network.messages where opportunity_id = ${oppId} and direction = 'outbound'`).toEqual([]);

      // Must record explicit minor_frontier_lock_blocked audit event in network.staff_audit
      const lockAudits = await sql<{ action: string; ok: boolean; detail: Record<string, unknown> }[]>`
        select action, ok, detail from network.staff_audit
        where actor = 'review_judge' and action = 'minor_frontier_lock_blocked' and target_id = ${oppId}`;
      expect(lockAudits).toHaveLength(1);
      expect(lockAudits[0]).toMatchObject({
        action: "minor_frontier_lock_blocked",
        ok: false,
        detail: {
          rubric: "minor",
          rosterHasMinor: true,
          attemptedProvider: "self_hosted",
          attemptedModel: "qwen3-32b-open",
          holdCategory: "SafetyHold",
        },
      });
    }, { friendshipReview: true, reviewJudge: downgradedJudge });
  }, T);
});
