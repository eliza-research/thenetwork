import { expect, test } from "vitest";
import { DAY, HOUR, MINUTE, type InitialInviteReceipt } from "@thenetwork/core";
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

async function probedGroupPlan(opts?: { ids?: string[]; quorum?: number; min?: number; target?: number; max?: number; yesBy?: string[] }) {
  const ids = opts?.ids ?? ["a", "b", "c"];
  const w = new Mini(ids.map(climber), { inlineJudge: holdEveryItem.inline, plans: false });
  await w.onboard(...ids);
  const now = w.clock.now();
  const plan: plans.Plan = {
    id: "plan_expiry_window", city: "nyc", activityId: "bouldering", place: { name: "Brooklyn Boulders", area: "Gowanus" },
    window: { start: now + 6 * DAY, end: now + 6 * DAY + 2 * HOUR }, invited: ids, alternates: [], partner: false,
    size: { min: opts?.min ?? ids.length, target: opts?.target ?? ids.length, max: opts?.max ?? ids.length },
    quorum: opts?.quorum ?? ids.length, probeDeadline: now + 4 * DAY,
    score: 0.6, u: {}, familiar: {}, createdAt: now, category: "hobby",
  };
  const submitted = submit(w, plan, now);
  await w.net.tick(now);
  const item = heldItem(w, submitted);
  expect(w.net.review(item.oppId, "approve", { reviewer: "sim_staff" })).toBe(true);
  expect(await w.runUntil(() => ids.every(id => w.probed(id)), 2 * DAY)).toBe(true);
  for (const id of opts?.yesBy ?? ["a", "b"]) await w.say(id, "yes");
  const probeAt = oppOf(w, item.oppId).sentAt!["c"]!;
  return { w, oppId: item.oppId, probeAt };
}

test.each([
  ["at the exact 48-hour deadline", 0],
  ["10 minutes after the 48-hour deadline", 10 * MINUTE],
])("expired plan probe answer %s before the next tick is not counted and does not book the plan", async (_label, offsetMs) => {
  const { w, oppId, probeAt } = await probedGroupPlan();
  w.clock.set(probeAt + 48 * HOUR + offsetMs);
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

test("plan probe answer received before the deadline but processed after still books the plan", async () => {
  const { w, oppId, probeAt } = await probedGroupPlan();
  const deadline = probeAt + 48 * HOUR;
  const processedAt = deadline + 10 * MINUTE;
  w.clock.set(processedAt);

  await w.net.onInbound({
    id: "timely-received-late-processed-plan",
    memberId: "c",
    body: "Yes I'm in!",
    ts: processedAt,
    signedReceivedAt: deadline - MINUTE,
    channel: "sms",
  });

  expect(oppOf(w, oppId).stage).toBe("scheduled");
  expect(w.meetings).toHaveLength(1);
  expect(w.log("probe_answer").filter(l => l.detail.memberId === "c" && l.detail.yes === true)).toHaveLength(1);
  expect(w.log("probe_answer").filter(l => l.detail.memberId === "c" && l.detail.expired)).toEqual([]);
});

test("known-unsent plan invite past deadline is released as unsent rather than expired and does not fire an older endedProbe", async () => {
  const { w, oppId, probeAt } = await probedGroupPlan();
  const olderKey = "older_expired_probe:c";
  w.net.init({
    ...w.ctx(),
    initialInviteReceipt: (key): InitialInviteReceipt =>
      key === olderKey ? { kind: "accepted", at: probeAt - 3 * DAY } : { kind: "not_sent" },
  });
  const state = w.net.exportState();
  const cMember = state.members.find(m => m.id === "c")!;
  cMember.endedProbe = { oppId: "older_expired_probe", sentAt: probeAt - 3 * DAY, endedAt: probeAt - DAY, receiptKey: olderKey, told: false };
  w.net.importState(state);

  w.clock.set(probeAt + 48 * HOUR + 10 * MINUTE);
  const mark = w.mark();

  await w.say("c", "Yes I'm in!");

  expect(oppOf(w, oppId).stage).not.toBe("scheduled");
  expect(w.meetings).toHaveLength(0);
  expect(w.probed("c")).toBe(false);
  expect(w.log("plan_probe_unavailable").some(l => l.detail.memberId === "c" && l.detail.reason === "not_delivered")).toBe(true);
  expect(w.log("probe_answer").filter(l => l.detail.memberId === "c")).toEqual([]);
  expect(w.to("c", mark).some(s => s.body === copy.probeEnded)).toBe(false);
});

test.each(["pending", "accepted"] as const)("the group plan records only confirmed non-responses (%s)", async receipt => {
  const { w, oppId, probeAt } = await probedGroupPlan();
  w.net.init({ ...w.ctx(), initialInviteReceipt: () => receipt === "pending" ? undefined : { kind: "accepted", at: probeAt } });
  w.clock.set(probeAt + 48 * HOUR);
  await w.net.tick(w.clock.now());
  const unanswered = receipt === "pending" ? [] : ["c"];
  expect(w.log("probe_answer").filter(row => row.detail.expired).map(row => row.detail.memberId)).toEqual(unanswered);
  expect(w.net.exportState().interactions.find(record => record.id === oppId)).toMatchObject({
    outcome: "expired", declinedBy: [], noResponse: unanswered,
  });
});

test("a refused group plan attributes the refusal to the member who said no", async () => {
  const { w, oppId } = await probedGroupPlan();
  const at = w.clock.now();
  await w.say("c", "No thanks");
  expect(w.net.exportState().interactions.find(record => record.id === oppId)).toMatchObject({
    outcome: "declined", declinedBy: ["c"], declinedAt: { c: at },
  });
});

test("expired late-join plan probe answer on an already scheduled plan is not counted", async () => {
  const { w, oppId, probeAt } = await probedGroupPlan({
    ids: ["a", "b", "c", "d"],
    min: 3,
    target: 4,
    max: 4,
    quorum: 3,
    yesBy: ["a", "b", "d"],
  });
  expect(oppOf(w, oppId).stage).toBe("scheduled");
  expect(w.probed("c")).toBe(true);

  w.clock.set(probeAt + 48 * HOUR + 10 * MINUTE);
  const mark = w.mark();

  await w.say("c", "Yes I'm in!");

  expect(oppOf(w, oppId).stage).toBe("scheduled");
  expect(oppOf(w, oppId).planRun?.answers["c"]).toBe("no");
  expect(w.probed("c")).toBe(false);
  expect(w.log("probe_answer").filter(l => l.detail.memberId === "c" && l.detail.yes === true)).toEqual([]);
  expect(w.log("probe_answer").filter(l => l.detail.memberId === "c").map(l => l.detail.expired)).toEqual([true]);
  expect(w.to("c", mark).map(s => s.body)).toEqual([copy.probeEnded]);
});
