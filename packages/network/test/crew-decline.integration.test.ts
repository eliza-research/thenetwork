import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

const ids = ["a", "b", "c", "d", "e", "f"];
const members = ids.map(id => ({ id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Prospect Heights", interests: ["coffee", "climbing"] }));

const awaitingKind = (w: Mini, id: string) => w.net.memberList().find(m => m.id === id)?.awaiting?.kind;

async function crewOfferPending() {
  const w = new Mini(members, { inlineJudge: holdEveryItem.inline, plans: true, matchingEnabled: true });
  await w.onboard(...ids);
  expect(await w.runUntil(() => w.net.reviewQueue().some(q => q.origin === "planner"), 14 * DAY)).toBe(true);
  const q = w.net.reviewQueue().find(q => q.origin === "planner")!;
  expect(w.net.review(q.oppId, "approve", { reviewer: "sim_staff", revision: q.revision })).toBe(true);
  await w.answerProbes(ids);
  const plan = w.net.exportState().opps.find(o => o.id === q.oppId)!;
  expect(plan.stage).toBe("scheduled");
  const going = plan.status.filter(([, status]) => status === "yes").map(([id]) => id);
  expect(going.length).toBeGreaterThanOrEqual(3);
  await w.run(Math.max(0, plan.plan!.window.start + HOUR - w.clock.now()));
  for (const id of going) await w.say(id, "Thanks for arranging this.");
  await w.run(3 * HOUR);
  for (const id of going) await w.say(id, "We all came, it was great. I'd do it again.");
  expect(w.log("crew_offered")).toHaveLength(1);
  const target = going[0]!;
  expect(await w.runUntil(() => awaitingKind(w, target) === "crew", 2 * DAY)).toBe(true);
  return { w, target, going };
}

test("control: a plain no declines the crew session", async () => {
  const { w, target } = await crewOfferPending();
  await w.say(target, "no");
  expect(w.log("crew_answer").map(row => row.detail)).toEqual([
    expect.objectContaining({ memberId: target, yes: false }),
  ]);
  expect(awaitingKind(w, target)).not.toBe("crew");
});

test("a crew decline phrased as something came up is recorded as a decline", async () => {
  const { w, target } = await crewOfferPending();
  await w.say(target, "something came up");
  expect(w.log("crew_answer").map(row => row.detail)).toEqual([
    expect.objectContaining({ memberId: target, yes: false }),
  ]);
  expect(awaitingKind(w, target)).not.toBe("crew");
});

test.each(["something came up", "I have to cancel"])("a crew decline %s does not cancel the member's booked meeting", async text => {
  const ids8 = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const members8 = ids8.map(id => ({ id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Prospect Heights", interests: ["coffee", "climbing"] }));
  const w = new Mini(members8, { inlineJudge: holdEveryItem.inline, plans: true, matchingEnabled: true });
  await w.onboard(...ids8);
  expect(await w.runUntil(() => w.net.reviewQueue().some(q => q.origin === "planner"), 14 * DAY)).toBe(true);
  const q = w.net.reviewQueue().find(q => q.origin === "planner")!;
  expect(w.net.review(q.oppId, "approve", { reviewer: "sim_staff", revision: q.revision })).toBe(true);
  await w.answerProbes(ids8);
  const plan = w.net.exportState().opps.find(o => o.id === q.oppId)!;
  expect(plan.stage).toBe("scheduled");
  const going = plan.status.filter(([, status]) => status === "yes").map(([id]) => id);
  expect(going.length).toBeGreaterThanOrEqual(3);
  await w.run(Math.max(0, plan.plan!.window.start + HOUR - w.clock.now()));
  for (const id of going) await w.say(id, "Thanks for arranging this.");
  await w.run(3 * HOUR);
  for (const id of going.slice(0, 2)) await w.say(id, "We all came, it was great. I'd do it again.");
  const target = going[0]!;
  const outsider = ids8.find(id => !going.includes(id))!;
  const intro = w.propose([target, outsider]);
  expect(await w.runUntil(() => w.net.reviewQueue().some(item => item.oppId === intro), 2 * DAY)).toBe(true);
  const item = w.net.reviewQueue().find(i => i.oppId === intro)!;
  expect(w.net.review(item.oppId, "approve", { reviewer: "sim_staff", revision: item.revision })).toBe(true);
  expect(await w.runUntil(() => w.probed(target), 2 * DAY)).toBe(true);
  await w.say(target, "yes");
  expect(await w.runUntil(() => w.probed(outsider), 2 * DAY)).toBe(true);
  await w.say(outsider, "yes");
  const booked = () => w.net.exportState().opps.find(o => o.id === intro)!;
  expect(await w.runUntil(() => booked().stage === "scheduled", 2 * DAY)).toBe(true);
  expect(booked().status.find(([id]) => id === target)?.[1]).toBe("yes");
  await w.say(going[2]!, "We all came, it was great. I'd do it again.");
  expect(w.log("crew_offered")).toHaveLength(1);
  if (awaitingKind(w, target) === "booked") await w.say(target, "see you there");
  expect(await w.runUntil(() => awaitingKind(w, target) === "crew", 2 * DAY)).toBe(true);
  expect(booked().stage).toBe("scheduled");
  const mark = w.mark();
  await w.say(target, text);
  expect(booked().stage).toBe("scheduled");
  expect(w.log("crew_answer").map(row => row.detail)).toEqual([
    expect.objectContaining({ memberId: target, yes: false }),
  ]);
  expect(w.to(outsider, mark).filter(s => s.meta.type === "cancellation")).toEqual([]);
});

test("control: something came up with no crew offer still cancels a booked meeting", async () => {
  const w = new Mini(members, { inlineJudge: holdEveryItem.inline, plans: true, matchingEnabled: true });
  await w.onboard(...ids);
  const intro = w.propose(["a", "b"]);
  expect(await w.runUntil(() => w.net.reviewQueue().some(item => item.oppId === intro), 2 * DAY)).toBe(true);
  const item = w.net.reviewQueue().find(i => i.oppId === intro)!;
  expect(w.net.review(item.oppId, "approve", { reviewer: "sim_staff", revision: item.revision })).toBe(true);
  await w.answerProbes(["a", "b"]);
  const booked = () => w.net.exportState().opps.find(o => o.id === intro)!;
  expect(await w.runUntil(() => booked().stage === "scheduled", 2 * DAY)).toBe(true);
  await w.say("a", "something came up");
  expect(booked().stage).not.toBe("scheduled");
});
