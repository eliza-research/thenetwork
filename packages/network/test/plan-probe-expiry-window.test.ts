import { expect, test } from "vitest";
import { DAY, HOUR, MINUTE } from "@thenetwork/core";
import { type plans } from "@thenetwork/engine";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { copy } from "../src/copy.ts";
import { Mini } from "./mini.ts";

const climber = (id: string) => ({
  id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Greenpoint",
  interests: ["climbing", "hiking"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }],
});

const submit = (w: Mini, plan: plans.Plan, now: number) =>
  (w.net as unknown as { submitPlan(plan: plans.Plan, at: number): { id: string } | undefined }).submitPlan(plan, now)!.id;
const heldItem = (w: Mini, oppId: string) => w.net.reviewQueue().find(i => i.oppId === oppId)!;
const oppOf = (w: Mini, oppId: string) => w.net.exportState().opps.find(o => o.id === oppId)!;

async function probedGroupPlan() {
  const ids = ["a", "b", "c"];
  const w = new Mini(ids.map(climber), { inlineJudge: holdEveryItem.inline, plans: false });
  await w.onboard(...ids);
  const now = w.clock.now();
  const plan: plans.Plan = {
    id: "plan_expiry_window", city: "nyc", activityId: "bouldering", place: { name: "Brooklyn Boulders", area: "Gowanus" },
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
  const probeAt = oppOf(w, item.oppId).sentAt!["c"]!;
  return { w, oppId: item.oppId, probeAt };
}

test("expired plan probe answer before the next tick is not counted and does not book the plan", async () => {
  const { w, oppId, probeAt } = await probedGroupPlan();
  w.clock.set(probeAt + 48 * HOUR + 10 * MINUTE);
  const mark = w.mark();

  await w.say("c", "Yes I'm in!");

  expect(oppOf(w, oppId).stage).not.toBe("scheduled");
  expect(w.meetings).toHaveLength(0);
  expect(w.probed("c")).toBe(false);
  expect(w.log("probe_answer").filter(l => l.detail.memberId === "c" && l.detail.yes === true)).toEqual([]);
  expect(w.log("probe_answer").filter(l => l.detail.memberId === "c").map(l => l.detail.expired)).toEqual([true]);
  expect(w.to("c", mark).map(s => s.body)).toEqual([copy.probeEnded]);
});

test("post-tick plan probe expiry records endedAt at the response deadline so delayed replies after deadline hear probeEnded", async () => {
  const { w, probeAt } = await probedGroupPlan();
  const deadline = probeAt + 48 * HOUR;
  w.clock.set(deadline + 30 * MINUTE);
  await w.net.tick(w.clock.now());
  expect(w.probed("c")).toBe(false);

  const mark = w.mark();
  await w.net.onInbound({
    id: "delayed-plan-reply",
    memberId: "c",
    body: "Yes I'm in!",
    ts: w.clock.now(),
    signedReceivedAt: deadline + 10 * MINUTE,
    channel: "sms",
  });

  expect(w.to("c", mark).map(s => s.body)).toEqual([copy.probeEnded]);
});

test("plan probe answer inside the 48-hour response window still books the plan", async () => {
  const { w, oppId, probeAt } = await probedGroupPlan();
  w.clock.set(probeAt + 48 * HOUR - MINUTE);

  await w.say("c", "Yes I'm in!");

  expect(oppOf(w, oppId).stage).toBe("scheduled");
  expect(w.meetings).toHaveLength(1);
});
