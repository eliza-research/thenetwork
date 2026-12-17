// spec/costLedger.md, "Story: Know the cost of paid service work"
// The cost ledger on Postgres (issue #11, ops monitoring): a relay Clef classifier call to Workers AI and
// an LLM attempt each write one network.cost_ledger row with the real app and purpose, codes and counts
// only. Needs the dev Postgres on :54339 (pnpm exec tsx packages/db/dev-pg.ts up). No live call:
// the classifier's telemetry events and the LLM response info are fed in directly.
import {afterAll,beforeAll,expect,test} from "vitest";
import {randomUUID} from "node:crypto";
import {SQL} from "../../core/src/runtime/postgres.ts";
import {cloneTestDb,DEV_PG_PORT} from "../../db/dev-pg.ts";
import {CLEF_PRICE_PER_M_INPUT} from "../../engine/src/packs/love/clef.ts";
import {
  CostLedger,
  MINOR_COGS_LOAD_MULTIPLIER,
  PgCostSink,
  computeRolling30dPerMauCogs,
  costRatesFromEnv,
  evaluateCashflowThrottle,
  isAnonymizedCohortId,
  queryRolling30dPerMauCogs,
  recordPerMauCost,
  type CostRow,
} from "../service/cost.ts";
import {relayClassifierFromEnv} from "../service/relay-endpoint.ts";

const db=`network_cost_${randomUUID().replaceAll("-","")}`;
const admin=new SQL({url:`postgres://${process.env.USER??"postgres"}@127.0.0.1:${DEV_PG_PORT}/postgres`,max:1});
const url=`postgres://${process.env.USER??"postgres"}@127.0.0.1:${DEV_PG_PORT}/${db}`;
const clock={now:()=>Date.UTC(2026,9,9,15)};
let sql:SQL;

/** The Postgres sink, with the writes the ledger does not await (they never slow the call they measure). */
class Tracked extends PgCostSink {
  pending:Promise<void>[]=[];
  override write(rows:CostRow[]){const p=super.write(rows);this.pending.push(p);return p;}
  async flush(){await Promise.all(this.pending);this.pending=[];}
}

beforeAll(async()=>{await cloneTestDb(db);sql=new SQL({url,max:2});},120_000);
afterAll(async()=>{await sql?.close();await admin.unsafe(`drop database if exists ${db} with (force)`);await admin.close();});

test("each relay Clef call that reached Workers AI is a cost row for its app; a cached answer or a miss costs nothing",async()=>{
  await sql`delete from network.cost_ledger`;
  const sink=new Tracked(sql),ledger=new CostLedger({sink,clock,rates:costRatesFromEnv({})});
  const meter=ledger.relayClefEvent("love");
  meter({model:"clef-flash",outcome:"ok",ms:120,inputTokens:1500,hold:["scam"],block:[],uncertain:false});
  meter({model:"clef-flash",outcome:"timeout",ms:2500,hold:[],block:[],uncertain:false});
  meter({model:"clef-flash",outcome:"cached",ms:1,hold:[],block:[],uncertain:false});
  meter({model:"clef-flash",outcome:"miss",ms:1,hold:[],block:[],uncertain:false});
  await sink.flush();
  const rows=await sql`select app_id,kind,provider,cost_usd::float8 as usd,detail from network.cost_ledger order by detail->>'outcome'`;
  expect(rows).toHaveLength(2);
  expect(rows.map((r:any)=>[r.app_id,r.kind,r.provider,r.detail.purpose,r.detail.outcome])).toEqual([["love","other","workers_ai","relay_classifier","ok"],["love","other","workers_ai","relay_classifier","timeout"]]);
  expect(rows[0].usd).toBeCloseTo(1500*CLEF_PRICE_PER_M_INPUT["clef-flash"]/1e6,12);
  // Codes and counts only: no text, no category, no member.
  expect(Object.keys(rows[0].detail).sort()).toEqual(["inputTokens","model","outcome","purpose"]);

  // COST_CLEF_RELAY_USD is a flat price per call.
  await sql`delete from network.cost_ledger`;
  const flat=new CostLedger({sink,clock,rates:costRatesFromEnv({COST_CLEF_RELAY_USD:"0.0002"})});
  flat.relayClefEvent("friendship")({model:"clef",outcome:"ok",ms:90,inputTokens:9000,hold:[],block:[],uncertain:false});
  await sink.flush();
  expect((await sql`select app_id,cost_usd::float8 as usd from network.cost_ledger`).map((r:any)=>[r.app_id,r.usd])).toEqual([["friendship",0.0002]]);

  await expect(relayClassifierFromEnv({},()=>{},ledger)("love")({text:"see you at 7",kind:"text",context:[],met:false})).rejects.toThrow("relay classifier not configured");
},60_000);

test("llmHooks writes one llm row per priced attempt with the real app and purpose",async()=>{
  await sql`delete from network.cost_ledger`;
  const sink=new Tracked(sql),ledger=new CostLedger({sink,clock});
  const {onResponse}=ledger.llmHooks("love","love_onboarding");
  const info={model:"gpt-6-luna",baseUrl:"https://api.surplus.example/v1",status:200,ok:true,latencyMs:800,attempt:0,regrows:0,request:{},
    usage:{promptTokens:900,completionTokens:120,reasoningTokens:0},costMicro:420,costKnown:true};
  onResponse!(info);
  onResponse!({...info,status:503,ok:false,attempt:1,costMicro:0,costKnown:false});
  await sink.flush();
  const rows=await sql`select app_id,kind,provider,cost_usd::float8 as usd,estimated,detail from network.cost_ledger`;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({app_id:"love",kind:"llm",provider:"api.surplus.example",estimated:false});
  expect(rows[0].usd).toBeCloseTo(0.00042,12);
  expect(rows[0].detail).toEqual({purpose:"love_onboarding",model:"gpt-6-luna",promptTokens:900,completionTokens:120,attempt:0,latencyMs:800});
},60_000);

test("migration 0131 cohort attribution, expanded cost kinds, PII guard, and rolling 30d per-MAU COGS view (adult vs minor 1.35x)", async () => {
  await sql`delete from network.cost_ledger`;
  const dayMs = Date.UTC(2026, 9, 30, 15);
  const oldDayMs = Date.UTC(2026, 8, 25, 15); // 35 days earlier -> outside 30-day window
  let now = dayMs;
  const simClock = { now: () => now };
  const sink = new Tracked(sql);
  const ledger = new CostLedger({ sink, clock: simClock });

  // Verify PII cohort rejection helper & DB check constraint
  expect(isAnonymizedCohortId("nyc_adult_w1")).toBe(true);
  expect(isAnonymizedCohortId("alice@example.com")).toBe(false);
  expect(isAnonymizedCohortId("+12125550199")).toBe(false);
  await expect(
    sql`insert into network.cost_ledger (id, app_id, day, at, kind, provider, cost_usd, cohort_id, tier, age_band)
        values ('pii_reject_1', 'ntwrk', '2026-10-30', ${new Date(dayMs)}, 'llm', 'surplus', 0.1, 'alice@example.com', 'free', 'adult')`,
  ).rejects.toThrow();

  // Record all 5 new CostKind categories across adult & minor cohorts
  const adultVideo = await recordPerMauCost(ledger, {
    app: "ntwrk", city: "NYC", category: "video_avatar", provider: "simli",
    costUsd: 40, activeMau: 100, cohortId: "nyc_q4_adult", tier: "paid", ageBand: "adult",
  }, now);
  const adultBot = await recordPerMauCost(ledger, {
    app: "ntwrk", city: "NYC", category: "meeting_bot", provider: "livekit",
    costUsd: 20, activeMau: 100, cohortId: "nyc_q4_adult", tier: "paid", ageBand: "adult",
  }, now);
  const adultGpu = await recordPerMauCost(ledger, {
    app: "ntwrk", city: "NYC", category: "gpu_cluster", provider: "vpc_sglang",
    costUsd: 30, activeMau: 100, cohortId: "nyc_q4_adult", tier: "paid", ageBand: "adult",
  }, now);
  const adultRcs = await recordPerMauCost(ledger, {
    app: "ntwrk", city: "NYC", category: "messaging_rcs", provider: "twilio_rcs",
    costUsd: 10, activeMau: 100, cohortId: "nyc_q4_adult", tier: "paid", ageBand: "adult",
  }, now);
  const minorTs = await recordPerMauCost(ledger, {
    app: "friendship", city: "NYC", category: "ts_human_escalation", provider: "observatory_ts",
    costUsd: 50, activeMau: 50, cohortId: "nyc_q4_minor", tier: "free", ageBand: "minor",
  }, now);

  // Write a row outside the rolling 30-day window to ensure it is excluded
  now = oldDayMs;
  await recordPerMauCost(ledger, {
    app: "ntwrk", city: "NYC", category: "video_avatar", provider: "simli",
    costUsd: 999, activeMau: 100, cohortId: "nyc_q4_adult", tier: "paid", ageBand: "adult",
  }, now);
  await sink.flush();

  expect(adultVideo.kind).toBe("video_avatar");
  expect(adultBot.kind).toBe("meeting_bot");
  expect(adultGpu.kind).toBe("gpu_cluster");
  expect(adultRcs.kind).toBe("channel_rcs");
  expect(minorTs.kind).toBe("ts_human_escalation");
  expect(minorTs.minorLoadMultiplier).toBe(MINOR_COGS_LOAD_MULTIPLIER);
  expect(minorTs.costPerMauUsd).toBe(1);
  expect(minorTs.effectiveCostPerMauUsd).toBe(1.35);

  const report = await queryRolling30dPerMauCogs(sql, { asOfDay: "2026-10-30" });
  expect(report.windowStartDay).toBe("2026-10-01");
  expect(report.cohorts).toHaveLength(2);
  // Adult: $100 / 100 MAU = $1.00 raw & effective (1.0x); 35-day-old $999 row excluded
  expect(report.adult.totalCost30dUsd).toBeCloseTo(100, 6);
  expect(report.adult.activeMau).toBe(100);
  expect(report.adult.minorLoadMultiplier).toBe(1);
  expect(report.adult.costPerMau30dUsd).toBeCloseTo(1, 6);
  expect(report.adult.effectiveCostPerMau30dUsd).toBeCloseTo(1, 6);
  // Minor: $50 / 50 MAU = $1.00 raw, $1.35 effective (1.35x load)
  expect(report.minor.totalCost30dUsd).toBeCloseTo(50, 6);
  expect(report.minor.activeMau).toBe(50);
  expect(report.minor.minorLoadMultiplier).toBe(1.35);
  expect(report.minor.costPerMau30dUsd).toBeCloseTo(1, 6);
  expect(report.minor.effectiveCostPerMau30dUsd).toBeCloseTo(1.35, 6);
  expect(report.byKind).toEqual({
    video_avatar: 40,
    meeting_bot: 20,
    gpu_cluster: 30,
    channel_rcs: 10,
    ts_human_escalation: 50,
  });

  // Verify in-memory aggregator matches Postgres view output
  const rawRows = (await sql`
    select id, app_id, day::text as day, extract(epoch from at) * 1000 as at_ms, kind, provider,
           quantity::float8 as quantity, unit_cost_usd::float8 as unit_cost_usd, cost_usd::float8 as cost_usd,
           estimated, cohort_id, tier, age_band, detail
    from network.cost_ledger
  ` as any[]).map(r => ({
    id: r.id, app: r.app_id, day: r.day, at: Number(r.at_ms), kind: r.kind, provider: r.provider,
    quantity: r.quantity, unitCostUsd: r.unit_cost_usd, costUsd: r.cost_usd, estimated: r.estimated,
    cohortId: r.cohort_id, tier: r.tier, ageBand: r.age_band, detail: r.detail,
  })) as CostRow[];
  const memReport = computeRolling30dPerMauCogs(rawRows, { asOfDay: "2026-10-30" });
  expect(memReport.adult).toEqual(report.adult);
  expect(memReport.minor).toEqual(report.minor);
  expect(memReport.byKind).toEqual(report.byKind);

  // Verify 4-state throttle integrates cleanly with rolling 30d COGS & T&S escalation ratio
  const freeze = evaluateCashflowThrottle({
    dailySpendUsd: 20, dailyRevenueUsd: 100, activeMau: 1000,
    rolling30dCogsPerMauUsd: 2.65, runwayMonths: 18, tsEscalationRatio: 0.08,
  });
  expect(freeze.state).toBe("FREEZE_PAID_GROWTH");
  expect(freeze.allowPaidGrowth).toBe(false);
  expect(freeze.allowMinorSafetyReviewJudge).toBe(true);
}, 60_000);
