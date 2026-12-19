import { describe, expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { type plans } from "@thenetwork/engine";
import { Mini } from "./mini.ts";
import { holdEveryItem, simulatedReviewJudge } from "../../engine/src/reviewJudge.ts";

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

async function timedPairProbe() {
  const w = new Mini([climber("a"), climber("b")], { inlineJudge: simulatedReviewJudge({ exceptions: false }) });
  await w.onboard("a", "b");
  w.propose(["a", "b"]);
  expect(await w.runUntil(() => w.probed("a") || w.probed("b"))).toBe(true);
  const id = w.probed("a") ? "a" : "b";
  return { w, id };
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

  test.each([
    "Yes, but those days don't work for me",
    "Yes, but these dates don't work",
    "Sure, but both dates are out",
  ])("a reply that refuses every offered day (%s) does not book the member or an offered time", async phrase => {
    const { w, oppId } = await groupPlan();
    await w.say("c", phrase);
    expect(w.meetings).toEqual([]);
    expect(statusOf(w, oppId, "c")).not.toBe("yes");
    expect(w.probed("c")).toBe(true);

    const pair = await timedPairProbe();
    await pair.w.say(pair.id, phrase);
    await pair.w.say(pair.id === "a" ? "b" : "a", "yes");
    await pair.w.runUntil(() => pair.w.meetings.length > 0, 2 * DAY);
    expect(pair.w.meetings).toEqual([]);
  });

  test("a plain yes still books the group", async () => {
    const { w, oppId } = await groupPlan();
    await w.say("c", "yes");
    expect(w.meetings).toMatchObject([{ proposalId: oppId, participants: ["a", "b", "c"] }]);
  });

  test("a yes using 'out of my comfort zone' still books the offered time", async () => {
    const { w, oppId } = await groupPlan();
    await w.say("c", "Yes, this time is out of my comfort zone, let's do it!");
    expect(w.meetings).toMatchObject([{ proposalId: oppId, participants: ["a", "b", "c"] }]);
  });

  test.each([
    "The time is impossible.",
    "That time is bad.",
  ])("a bare time complaint (%s) on a regular timed probe stays open without recording yes", async phrase => {
    const { w, id } = await timedPairProbe();
    await w.say(id, phrase);
    expect(w.log("probe_answer").filter(l => l.detail.memberId === id && l.detail.yes === true)).toEqual([]);
    expect(w.probed(id)).toBe(true);
    expect(w.meetings).toEqual([]);
  });
});
