// spec/probeReply.md, "A yes that refuses the remainder as well does not book it": a plan-probe
// reply that refuses every offered time must not count as acceptance, so the member is not
// booked into the group seat or quorum. spec/reviewedGroupJourney.md: a decline cannot count
// towards quorum.
import { describe, expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { type plans } from "@thenetwork/engine";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

const climber = (id: string) => ({
  id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Greenpoint",
  interests: ["climbing", "hiking"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }],
});

const submit = (w: Mini, plan: plans.Plan, now: number) =>
  (w.net as unknown as { submitPlan(plan: plans.Plan, at: number): { id: string } | undefined }).submitPlan(plan, now)!.id;
const heldItem = (w: Mini, oppId: string) => w.net.reviewQueue().find(i => i.oppId === oppId)!;
const oppOf = (w: Mini, oppId: string) => w.net.exportState().opps.find(o => o.id === oppId)!;
const statusOf = (w: Mini, oppId: string, id: string) => new Map(oppOf(w, oppId).status).get(id);

async function groupPlan() {
  const ids = ["a", "b", "c"];
  const w = new Mini(ids.map(climber), { inlineJudge: holdEveryItem.inline, plans: false });
  await w.onboard(...ids);
  const now = w.clock.now();
  const plan: plans.Plan = {
    id: "plan_time_refusal", city: "nyc", activityId: "bouldering", place: { name: "Brooklyn Boulders", area: "Gowanus" },
    window: { start: now + 6 * DAY, end: now + 6 * DAY + 2 * HOUR }, invited: ids, alternates: [], partner: false,
    size: { min: 3, target: 3, max: 3 }, quorum: 3, probeDeadline: now + 4 * DAY,
    score: 0.6, u: {}, familiar: {}, createdAt: now, category: "hobby",
  };
  const submitted = submit(w, plan, now);
  await w.net.tick(now);
  const item = heldItem(w, submitted);
  expect(w.net.review(item.oppId, "approve", { reviewer: "sim_staff" })).toBe(true);
  expect(await w.runUntil(() => ids.every(id => w.probed(id)), 2 * DAY)).toBe(true);
  await w.say("a", "yes");
  await w.say("b", "yes");
  return { w, oppId: item.oppId };
}

describe("plan probe time refusal", () => {
  test.each([
    "Yes, but none of those times work for me",
    "I'd say yes but the time is impossible.",
  ])("a reply that refuses every offered time (%s) does not book the member", async phrase => {
    const { w, oppId } = await groupPlan();
    await w.say("c", phrase);
    expect(w.meetings).toEqual([]);
    expect(oppOf(w, oppId).planRun?.answers["c"]).not.toBe("yes");
    expect(statusOf(w, oppId, "c")).not.toBe("yes");
    expect(w.probed("c")).toBe(true);
  });

  test("a plain yes still books the group", async () => {
    const { w, oppId } = await groupPlan();
    await w.say("c", "yes");
    expect(w.meetings).toMatchObject([{ proposalId: oppId, participants: ["a", "b", "c"] }]);
  });
});
