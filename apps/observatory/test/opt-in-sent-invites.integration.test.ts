import { expect, test } from "vitest";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { simulatedReviewJudge } from "../../../packages/engine/src/reviewJudge.ts";
import { ConsentNetwork } from "../../../packages/network/src/network.ts";
import { DEFAULT_START, generatePersonas, World } from "../../../packages/sim/src/index.ts";
import { Projector } from "../src/projector.ts";
import { RealSource } from "../src/sources/real.ts";
import { Store, emptyCounters } from "../src/store.ts";
import { dropTestDb, pgAvailable, testDb } from "../../../packages/db/test/pg.ts";

test.skipIf(!pgAvailable)("the opt-in rate counts only proposals that reached a member, in game and real mode", async () => {
  const seed = 4;
  const personas = generatePersonas({ n: 80, seed, joinSpreadDays: 7, cityWeights: { nyc: 1, sf: 0 } });
  const store = new Store({ mode: "game", label: "Synthetic", dataset: "Synthetic",
    capabilities: { canStep: true, canIntervene: false, hiddenTruth: true, readOnly: false } },
  { now: DEFAULT_START, start: DEFAULT_START, day: 1, playing: false, speed: 0, waitingForPlayer: false });
  for (const p of personas) store.upsertMember({
    id: p.id, name: p.name, city: p.homeCity, joined: false, minor: p.public.claimedAge < 18, state: "not_joined", counters: emptyCounters(),
  });
  const projector = new Projector(store);
  const world = new World({ seed, personas, days: 10, app: "ntwrk", failureRate: 0.25, network: new ConsentNetwork({ seed, inlineJudge: simulatedReviewJudge({ exceptions: false }) }), writeLog: false,
    onRecord: record => projector.apply(record) });
  await world.run();
  const proposals = world.channel.all().filter(m => m.direction === "outbound" && !m.system && m.meta?.type === "proposal" && m.meta.proposalId && store.opps.has(m.meta.proposalId));
  expect(proposals.some(m => m.status !== "delivered")).toBe(true);
  expect(store.counts.invites).toBe(proposals.filter(m => m.status === "delivered").length);

  const url = await testDb();
  const sql = new SQL(url);
  const at = new Date(Date.UTC(2026, 9, 9, 16));
  const opportunity = "opt-in-opportunity";
  let real: RealSource | undefined;
  try {
    await sql`insert into network.members(app_id,id,name,age,home_city,home_area,joined_at) values
      ('ntwrk','opt-in-ari','Ari',30,'nyc','Park Slope',${at}),
      ('ntwrk','opt-in-blair','Blair',30,'nyc','Park Slope',${at}),
      ('ntwrk','opt-in-cam','Cam',30,'nyc','Park Slope',${at}),
      ('ntwrk','opt-in-dee','Dee',30,'nyc','Park Slope',${at})`;
    await sql`insert into network.opportunities(app_id,id,kind,state,city,objective) values
      ('ntwrk',${opportunity},'intro','INVITING','nyc','Meet a local walking group')`;
    await sql`insert into network.participations(app_id,opportunity_id,member_id,role,status) values
      ('ntwrk',${opportunity},'opt-in-ari','participant','accepted'),
      ('ntwrk',${opportunity},'opt-in-blair','participant','invited'),
      ('ntwrk',${opportunity},'opt-in-cam','participant','invited'),
      ('ntwrk',${opportunity},'opt-in-dee','participant','invited')`;
    await sql`insert into network.messages(app_id,id,member_id,direction,body,status,type,opportunity_id,ts) values
      ('ntwrk','opt-in-sent','opt-in-ari','outbound','A possible outing','delivered','proposal',${opportunity},${at}),
      ('ntwrk','opt-in-stopped','opt-in-blair','outbound','A possible outing','refused_opted_out','proposal',${opportunity},${at}),
      ('ntwrk','opt-in-capped','opt-in-cam','outbound','A possible outing','refused_person_cap','proposal',${opportunity},${at}),
      ('ntwrk','opt-in-read','opt-in-dee','outbound','A possible outing','read','proposal',${opportunity},${at})`;

    real = new RealSource({ url, service: false, pollMs: 3_600_000, pushMs: 3_600_000 });
    await real.init();
    const state = real.state();
    expect(state.env.error).toBeUndefined();
    const optIn = state.stats.scorecard!.find(m => m.key === "opt_in")!;
    expect([optIn.n, optIn.value]).toEqual([2, 0.5]);
  } finally {
    await real?.dispose();
    await sql.close();
    await dropTestDb();
  }
}, 90_000);
