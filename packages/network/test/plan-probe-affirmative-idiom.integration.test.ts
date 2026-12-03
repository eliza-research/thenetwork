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
const oppOf = (w: Mini, oppId: string) => w.net.exportState().opps.find(o => o.id === oppId)!;
const statusOf = (w: Mini, oppId: string, id: string) => new Map(oppOf(w, oppId).status).get(id);
const answersOf = (w: Mini, id: string) => w.log("probe_answer").filter(l => l.detail.memberId === id);

async function heldGroupPlan() {
  const ids = ["a", "b", "c"];
  const w = new Mini(ids.map(climber), { inlineJudge: holdEveryItem.inline, plans: false });
  await w.onboard(...ids);
  const now = w.clock.now();
  const plan: plans.Plan = {
    id: "plan_affirmative_idiom", city: "nyc", activityId: "bouldering", place: { name: "Brooklyn Boulders", area: "Gowanus" },
    window: { start: now + 6 * DAY, end: now + 6 * DAY + 2 * HOUR }, invited: ids, alternates: [], partner: false,
    size: { min: 3, target: 3, max: 3 }, quorum: 3, probeDeadline: now + 4 * DAY,
    score: 0.6, u: {}, familiar: {}, createdAt: now, category: "hobby",
  };
  const submitted = submit(w, plan, now);
  await w.net.tick(now);
  const item = w.net.reviewQueue().find(i => i.oppId === submitted)!;
  expect(w.net.review(item.oppId, "approve", { reviewer: "sim_staff" })).toBe(true);
  expect(await w.runUntil(() => ids.every(id => w.probed(id)), 2 * DAY)).toBe(true);
  await w.say("a", "yes");
  await w.say("b", "yes");
  return { w, oppId: item.oppId };
}

// spec/probeReply.md, "Make a choice about a proposed opportunity" and "A model reading cannot replace a definite
// or qualified answer": the rule-based reading of "No way I'd miss it" is a definite answer, so no model reading can
// correct it. Its "no" refuses the miss, so the member's actual answer is yes.
describe("plan probe affirmative idiom", () => {
  test.each([
    "No way I'd miss it",
    "no way i would miss this",
    "No way I'm missing it!",
    "There's no way we'd miss it",
    "No way I'd skip it",
    "No way I'd miss it, see you there",
    "There's no way I'm not coming",
    "There's no way I won't be there",
    "No way I'm not coming",
    "No way I'm not going",
  ])("a reply that says the member will not miss the plan (%s) books the member", async phrase => {
    const { w, oppId } = await heldGroupPlan();
    await w.say("c", phrase);
    expect(answersOf(w, "c")).toMatchObject([{ detail: { yes: true, plan: true } }]);
    expect(statusOf(w, oppId, "c")).toBe("yes");
    expect(w.meetings).toMatchObject([{ proposalId: oppId, participants: ["a", "b", "c"] }]);
    expect(w.log("probe_closed")).toEqual([]);
  });

  test.each([
    "No way",
    "No way!",
    "No way I'm coming",
    "no way i'd come",
    "No way I can miss work",
    "No way. I'd miss it.",
    "No way I'm doing that",
    "no way I'm not going, I'm sick",
    "no way we're not going, we're out of town",
    "No way I'm not going back there",
    "No way I'm not going to that place again",
    "No way I'm not coming without my partner",
    "no way I'm not coming this time either",
    "no way I'm not going with him",
    "No way I won't be there late, traffic is bad",
  ])("a refusal that opens with \"no way\" (%s) declines the member and books nothing", async phrase => {
    const { w, oppId } = await heldGroupPlan();
    await w.say("c", phrase);
    expect(answersOf(w, "c")).toMatchObject([{ detail: { yes: false, plan: true } }]);
    expect(statusOf(w, oppId, "c")).not.toBe("yes");
    expect(w.meetings).toEqual([]);
  });

  test.each([
    "No way I'd miss it",
    "No way, I can't make it",
  ])("a booked member's reply (%s) is read for what it says", async phrase => {
    const w = new Mini([climber("a"), climber("b")], { inlineJudge: simulatedReviewJudge({ exceptions: false }) });
    await w.onboard("a", "b");
    const oppId = w.propose(["a", "b"]);
    await w.answerProbes(["a", "b"]);
    expect(w.meetings).toHaveLength(1);
    await w.say("a", phrase);
    const keepsSeat = phrase === "No way I'd miss it";
    expect(w.log("plan_confirmed").some(l => l.detail.memberId === "a" && l.detail.how === "said")).toBe(keepsSeat);
    expect(statusOf(w, oppId, "a") === "yes").toBe(keepsSeat);
    expect(w.log("booked_cancelled").some(l => l.detail.memberId === "a")).toBe(!keepsSeat);
  });

  test.each([
    "No way she'd miss it",
    "No way my boss would miss it",
  ])("a statement about someone else (%s) does not book the member", async phrase => {
    const { w, oppId } = await heldGroupPlan();
    await w.say("c", phrase);
    expect(statusOf(w, oppId, "c")).not.toBe("yes");
    expect(w.meetings).toEqual([]);
  });
});
