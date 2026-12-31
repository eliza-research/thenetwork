// spec/standingIntent.md, "Changed matching evidence starts another standing intent search": keep the last
// searched evidence. spec/runtimeUnit.md: a prepared run searched the captured input, not the commit's input.
import { describe, expect, test } from "vitest";
import { HOUR, MINUTE } from "@thenetwork/core";
import { MemoryStore, runTick } from "../src/index.ts";
import { Mini, type Spec } from "./mini.ts";

const partner = (id: string, name: string, hobby: string, skill: string): Spec => ({ id, name, age: 30, area: "Greenpoint",
  interests: [hobby], skills: [skill], wants: [{ objective: `find a regular ${hobby} partner`, category: "hobby" as const }] });
const PEOPLE: Spec[] = [
  partner("a", "Ana Diaz", "climbing", "belaying"), partner("c", "Cy Moss", "chess", "openings"),
  partner("e", "Eve Lund", "pottery", "glazing"), partner("f", "Fay Roe", "pottery", "glazing"),
];

/** Cy starts climbing: new matchable facets and a fresh standing intent that Ana's intent can match. */
function cyClimbs(w: Mini) {
  const now = w.clock.now();
  for (const [kind, tag] of [["interest", "climbing"], ["skill", "belaying"]] as const) {
    w.facets.push({ id: `c:${kind}:${tag}`, memberId: "c", kind, value: tag, tags: [tag], scope: "matchable", provenance: "said",
      confidence: 0.9, validFrom: now, source: "chat", observedAt: now, inferred: false, confirmedByMember: true });
  }
  w.intents.push({ id: "c:want:climbing", memberId: "c", objective: "find a regular climbing partner", category: "hobby", horizonDays: 60, status: "active", createdAt: now });
}

/** Cy's climbing facts only. A new intent would change the searched intent ids (shared evidence) and compute the run again. */
function cyClimbingFacets(w: Mini) {
  const now = w.clock.now();
  for (const [kind, tag] of [["interest", "climbing"], ["skill", "belaying"]] as const) {
    w.facets.push({ id: `c:${kind}:${tag}`, memberId: "c", kind, value: tag, tags: [tag], scope: "matchable", provenance: "said",
      confidence: 0.9, validFrom: now, source: "chat", observedAt: now, inferred: false, confirmedByMember: true });
  }
}

async function dailyRun(change: "none" | "during" | "after") {
  let runs = 0;
  const w = new Mini(PEOPLE, { maxNewPerDay: 20, plans: false, growth: false, selective: false, onEngineRun: () => { runs++; } });
  await w.onboard("a", "c", "e", "f");
  const store = new MemoryStore();
  await store.save(w.net.exportState());
  const pairs = async () => (await store.load())!.opps.filter(o => o.origin === "engine").map(o => [...o.participants].sort().join("+"));
  w.clock.advance(HOUR);
  let unit = 0;
  // runTick: unit 1 captures the input, the engine runs outside the lock, unit 2 commits the prepared result.
  expect(await runTick(w.net, store, w.clock.now(), async run => {
    if (++unit === 2 && change === "during") cyClimbs(w);
    return run();
  })).toBe(true);
  expect(unit).toBe(2);
  const daily = { runs, pairs: await pairs() };
  if (change === "after") cyClimbs(w);
  for (let i = 0; i < 3; i++) {
    w.clock.advance(10 * MINUTE);
    expect(await runTick(w.net, store, w.clock.now())).toBe(true);
  }
  return { daily, runs, pairs: await pairs() };
}

describe("a prepared engine run keeps the evidence it searched", () => {
  test("evidence that changed during a standing-intent recheck starts another recheck on the next tick", async () => {
    let runs = 0;
    const w = new Mini(PEOPLE, { maxNewPerDay: 20, plans: false, growth: false, selective: false, onEngineRun: () => { runs++; } });
    await w.onboard("a", "c", "e", "f");
    const store = new MemoryStore();
    await store.save(w.net.exportState());
    const pairs = async () => (await store.load())!.opps.filter(o => o.origin === "engine").map(o => [...o.participants].sort().join("+"));
    w.clock.advance(HOUR);
    expect(await runTick(w.net, store, w.clock.now())).toBe(true);
    expect({ runs, pairs: await pairs() }).toEqual({ runs: 1, pairs: ["e+f"] });
    // Eve's new interest starts a recheck. Cy's climbing facts arrive while that recheck runs.
    const now = w.clock.now();
    w.facets.push({ id: "e:interest:ceramics", memberId: "e", kind: "interest", value: "ceramics", tags: ["ceramics"], scope: "matchable",
      provenance: "said", confidence: 0.9, validFrom: now, source: "chat", observedAt: now, inferred: false, confirmedByMember: true });
    w.clock.advance(10 * MINUTE);
    let unit = 0;
    expect(await runTick(w.net, store, w.clock.now(), async run => {
      if (++unit === 2) cyClimbingFacets(w);
      return run();
    })).toBe(true);
    expect({ unit, runs, pairs: await pairs() }).toEqual({ unit: 2, runs: 2, pairs: ["e+f"] });
    for (let i = 0; i < 3; i++) {
      w.clock.advance(10 * MINUTE);
      expect(await runTick(w.net, store, w.clock.now())).toBe(true);
    }
    expect(await pairs()).toEqual(["e+f", "a+c"]);
    expect(runs).toBe(3);
  }, 120_000);

  test("evidence that changed during the daily engine run starts a recheck on the next tick", async () => {
    const r = await dailyRun("during");
    expect(r.daily).toEqual({ runs: 1, pairs: ["e+f"] });
    expect(r.pairs).toEqual(["e+f", "a+c"]);
    expect(r.runs).toBe(2);
  }, 120_000);

  test("control: the same change after the daily run starts a recheck", async () => {
    const r = await dailyRun("after");
    expect(r.daily).toEqual({ runs: 1, pairs: ["e+f"] });
    expect(r.pairs).toEqual(["e+f", "a+c"]);
    expect(r.runs).toBe(2);
  }, 120_000);

  test("control: unchanged evidence starts no recheck", async () => {
    const r = await dailyRun("none");
    expect(r.daily).toEqual({ runs: 1, pairs: ["e+f"] });
    expect(r.pairs).toEqual(["e+f"]);
    expect(r.runs).toBe(1);
  }, 120_000);
});
