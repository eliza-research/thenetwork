import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { Mini, type Spec } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

const T = 600_000;
const pair = ["a", "b"];
const climber = (id: string, name: string): Spec => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" }] });

async function probedRepeat() {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { inlineJudge: holdEveryItem.inline });
  await w.onboard(...pair);
  const id = w.propose(pair);
  expect(await w.runUntil(() => w.net.reviewQueue().some(o => o.oppId === id))).toBe(true);
  expect(w.net.review(id, "approve", { reviewer: "staff" })).toBe(true);
  await w.answerProbes(pair);
  expect(w.meetings).toHaveLength(1);
  const booked = w.mark();
  expect(await w.runUntil(() => pair.every(member => w.to(member, booked).some(message =>
    message.meta.proposalId === id && message.meta.type === "reminder")), 7 * DAY)).toBe(true);
  for (const member of pair) await w.say(member, "Yes, I'll be there.");
  expect(await w.runUntil(() => pair.every(member =>
    w.net.memberList().find(m => m.id === member)?.awaiting?.kind === "feedback"), 7 * DAY)).toBe(true);
  await w.say("a", "It was great. Would do it again.");
  await w.say("b", "It was great. Would do it again.");
  await w.run(DAY);
  const repeat = w.net.reviewQueue().find(o => o.origin === "second_encounter");
  expect(repeat).toBeDefined();
  expect(w.net.review(repeat!.oppId, "approve", { reviewer: "staff" })).toBe(true);
  expect(await w.runUntil(() => pair.some(member => w.probed(member)), 3 * DAY)).toBe(true);
  return { w, first: pair.find(member => w.probed(member))! };
}

// spec/repeatEncounter.md, "Require two independent responses about one recent completed opportunity"
test("a repeat time retry still goes out while both members permit the repeat", async () => {
  const { w, first } = await probedRepeat();
  const from = w.mark();
  await w.say(first, "Yes, but none of those times work for me");
  await w.run(HOUR);
  expect(w.to(first, from).filter(s => s.meta.type === "scheduling")).not.toEqual([]);
  expect(w.probed(first)).toBe(true);
}, T);

test.each(["category", "format"] as const)("a repeat time retry stops after the member stops permitting the %s", async change => {
  const { w, first } = await probedRepeat();
  const record = w.members.find(member => member.id === first)!;
  if (change === "category") record.prefs.categoriesOptIn = record.prefs.categoriesOptIn.filter(category => category !== "hobby");
  else record.prefs.formats = record.prefs.formats.filter(format => format !== "one_to_one");
  await w.run(HOUR);
  const from = w.mark();
  await w.say(first, "Yes, but none of those times work for me");
  await w.run(HOUR);
  expect(w.to(first, from).filter(s => s.meta.type === "scheduling")).toEqual([]);
  expect(w.probed(first)).toBe(false);
  expect(w.meetings).toHaveLength(1);
}, T);

test("a repeat time retry stops after the other member stops permitting the category", async () => {
  const { w, first } = await probedRepeat();
  const partner = pair.find(member => member !== first)!;
  const record = w.members.find(member => member.id === partner)!;
  record.prefs.categoriesOptIn = record.prefs.categoriesOptIn.filter(category => category !== "hobby");
  await w.run(HOUR);
  const from = w.mark();
  await w.say(first, "Yes, but none of those times work for me");
  await w.run(HOUR);
  expect(w.to(first, from).filter(s => s.meta.type === "scheduling")).toEqual([]);
  expect(w.probed(first)).toBe(false);
  expect(w.meetings).toHaveLength(1);
}, T);
