import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { crewOfferWindowMs } from "../../core/src/generated/crewOffer.ts";

const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
const members = ids.map(id => ({ id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Prospect Heights", interests: ["coffee", "climbing"] }));

async function setupPendingCrewOffer() {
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
  await w.run(plan.plan!.window.start + HOUR - w.clock.now());
  for (const id of going) await w.say(id, "Thanks for arranging this.");
  await w.run(3 * HOUR);
  for (const id of going.slice(0, 2)) await w.say(id, "We all came, it was great. I'd do it again.");

  const target = going[0]!;
  const outsider = ids.find(id => !going.includes(id))!;
  const intro = w.propose([target, outsider]);
  expect(await w.runUntil(() => w.net.reviewQueue().some(item => item.oppId === intro), 2 * DAY)).toBe(true);
  const introItem = w.net.reviewQueue().find(item => item.oppId === intro)!;
  expect(w.net.review(introItem.oppId, "approve", { reviewer: "sim_staff", revision: introItem.revision })).toBe(true);
  expect(await w.runUntil(() => w.probed(target), 2 * DAY)).toBe(true);

  await w.say(going[2]!, "We all came, it was great. I'd do it again.");
  expect(w.log("crew_offered")).toHaveLength(1);
  return { w, target, offeredAt: w.clock.now() };
}

test("a crew offer waits for the member's pending yes-or-no question and logs send_deferred once", async () => {
  const { w, target } = await setupPendingCrewOffer();
  expect(w.net.memberList().find(m => m.id === target)?.awaiting?.kind).toBe("probe");
  await w.run(12 * HOUR);
  expect(w.net.memberList().find(m => m.id === target)?.awaiting?.kind).toBe("probe");
  expect(w.log("send_deferred").filter(row => row.detail.memberId === target && row.detail.kind === "info")).toHaveLength(1);

  await w.say(target, "no");
  const crewPrompt = () => w.net.memberList().find(m => m.id === target)?.awaiting?.kind === "crew";
  expect(await w.runUntil(crewPrompt, DAY)).toBe(true);
  await w.say(target, "Yes, I'm in.");
  expect(w.log("crew_answer").map(row => row.detail)).toEqual([
    expect.objectContaining({ memberId: target, yes: true }),
  ]);
});

test("a deferred crew offer past the crew offer window is dropped rather than sent", async () => {
  const { w, target, offeredAt } = await setupPendingCrewOffer();
  const mark = w.mark();
  w.clock.set(offeredAt + crewOfferWindowMs + HOUR);
  await w.say(target, "no");
  expect(w.net.memberList().find(m => m.id === target)?.awaiting).toBeUndefined();
  await w.net.tick(w.clock.now());
  await w.run(DAY);
  expect(w.to(target, mark).filter(s => s.meta.type === "crew_offer")).toEqual([]);
  expect(w.net.memberList().find(m => m.id === target)?.awaiting?.kind).not.toBe("crew");
});
