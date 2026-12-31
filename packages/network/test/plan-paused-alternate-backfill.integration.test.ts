import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import type { plans } from "@thenetwork/engine";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

const climber = (id: string, name: string) => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }], shareable: true });
const probesTo = (w: Mini, id: string, from = 0) => w.to(id, from).filter(s => s.meta.type === "probe" || s.meta.type === "plan_probe");

async function openClimbingPlan(id: string) {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito"), climber("c", "Cleo Park"),
    climber("d", "Dev Rao"), climber("e", "Eli Moss"), climber("f", "Fay Lund")], { inlineJudge: holdEveryItem.inline });
  await w.onboard("a", "b", "c", "d", "e", "f");
  const now = w.clock.now();
  const plan: plans.Plan = {
    id, city: "nyc", activityId: "bouldering", place: { name: "Brooklyn Boulders", area: "Gowanus" },
    window: { start: now + 6 * DAY, end: now + 6 * DAY + 2 * HOUR }, invited: ["a", "b", "c", "d"], alternates: ["e", "f"], partner: false,
    size: { min: 4, target: 4, max: 4 }, quorum: 4, probeDeadline: now + 4 * DAY, score: 0.6, u: {}, familiar: {}, createdAt: now, category: "hobby",
  };
  (w.net as unknown as { submitPlan(plan: plans.Plan, at: number): void }).submitPlan(plan, now);
  await w.net.tick(w.clock.now());
  const item = w.net.reviewQueue()[0]!;
  expect(w.net.review(item.oppId, "approve", { reviewer: "sim_staff" })).toBe(true);
  expect(await w.runUntil(() => ["a", "b", "c", "d"].every(memberId => w.probed(memberId)), 2 * DAY)).toBe(true);
  return { w, item };
}

test("a reply to a different thread cannot fill or release a place on the current plan", async () => {
  const { w, item } = await openClimbingPlan("threaded_plan");
  const question = w.net.member("d").awaiting?.probeReceiptId;
  const other = w.net.member("c").awaiting?.probeReceiptId;
  expect(question).toBeTruthy();
  expect(other).toBeTruthy();
  const plan = () => w.net.opps.get(item.oppId)?.planRun;
  await w.say("d", "no", other);
  await w.say("d", "yes", null);
  expect(plan()?.answers.d).toBe("pending");
  expect(w.net.member("d").awaiting?.probeReceiptId).toBe(question);
  await w.say("d", "yes", question);
  expect(plan()?.answers.d).toBe("yes");
});

test("plan backfill skips an alternate who paused matching and probes the next eligible alternate", async () => {
  const { w, item } = await openClimbingPlan("paused_alternate_backfill");

  w.members.find(m => m.id === "e")!.state = "paused";
  const mark = w.mark();
  await w.say("d", "no");

  expect(await w.runUntil(() => w.probed("f"), 2 * DAY)).toBe(true);
  expect(probesTo(w, "e", mark)).toEqual([]);
  expect(probesTo(w, "f", mark)).toHaveLength(1);
  const opp = [...w.net.opps.values()].find(o => o.id === item.oppId)!;
  expect(opp.participants).not.toContain("e");
  expect(opp.participants).toContain("f");
});

test("plan backfill skips an alternate who opted out of the plan category and probes the next eligible alternate", async () => {
  const { w, item } = await openClimbingPlan("category_opt_out_alternate_backfill");

  w.members.find(m => m.id === "e")!.prefs.categoriesOptIn = ["social"];
  const mark = w.mark();
  await w.say("d", "no");

  expect(await w.runUntil(() => w.probed("f"), 2 * DAY)).toBe(true);
  expect(probesTo(w, "e", mark)).toEqual([]);
  expect(probesTo(w, "f", mark)).toHaveLength(1);
  const opp = [...w.net.opps.values()].find(o => o.id === item.oppId)!;
  expect(opp.participants).not.toContain("e");
  expect(opp.participants).toContain("f");
});

async function openDeferredClimbingPlan(id: string) {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito"), climber("c", "Cleo Park"),
    climber("d", "Dev Rao"), climber("e", "Eli Moss"), climber("f", "Fay Lund")], { inlineJudge: holdEveryItem.inline });
  await w.onboard("a", "b", "c", "d", "e", "f");
  w.clock.advance(9 * HOUR);
  const now = w.clock.now();
  const plan: plans.Plan = {
    id, city: "nyc", activityId: "bouldering", place: { name: "Brooklyn Boulders", area: "Gowanus" },
    window: { start: now + 6 * DAY, end: now + 6 * DAY + 2 * HOUR }, invited: ["a", "b", "c", "d"], alternates: ["e", "f"], partner: false,
    size: { min: 4, target: 4, max: 4 }, quorum: 4, probeDeadline: now + 4 * DAY, score: 0.6, u: {}, familiar: {}, createdAt: now, category: "hobby",
  };
  (w.net as unknown as { submitPlan(plan: plans.Plan, at: number): void }).submitPlan(plan, now);
  await w.net.tick(w.clock.now());
  const item = w.net.reviewQueue()[0]!;
  expect(w.net.review(item.oppId, "approve", { reviewer: "sim_staff" })).toBe(true);
  expect(["a", "b", "c", "d"].every(memberId => !w.probed(memberId))).toBe(true);
  return { w, item };
}

test("a seated member who pauses before probes go out is backfilled without evicting eligible peers", async () => {
  const { w, item } = await openDeferredClimbingPlan("paused_seat_before_probe");

  w.members.find(m => m.id === "a")!.state = "paused";
  expect(await w.runUntil(() => ["b", "c", "d", "e"].every(memberId => w.probed(memberId)), 2 * DAY)).toBe(true);
  expect(probesTo(w, "a")).toEqual([]);
  const opp = [...w.net.opps.values()].find(o => o.id === item.oppId)!;
  expect(opp.stage).toBe("probing");
  expect(opp.status.get("a")).toBe("unavailable");
  expect(opp.planRun?.answers["a"]).toBe("no");
  expect(opp.participants).toContain("e");
});

test("a seated member who opts out of the plan category before probes go out is backfilled without evicting earlier seats", async () => {
  const { w, item } = await openDeferredClimbingPlan("category_opt_out_seat_before_probe");

  w.members.find(m => m.id === "d")!.prefs.categoriesOptIn = ["social"];
  expect(await w.runUntil(() => ["a", "b", "c", "e"].every(memberId => w.probed(memberId)), 2 * DAY)).toBe(true);
  expect(probesTo(w, "d")).toEqual([]);
  const opp = [...w.net.opps.values()].find(o => o.id === item.oppId)!;
  expect(opp.stage).toBe("probing");
  expect(opp.status.get("d")).toBe("unavailable");
  expect(opp.planRun?.answers["d"]).toBe("no");
  expect(opp.participants).toContain("e");
});
