import { describe, expect, test } from "vitest";
import { Mini, type Spec } from "./mini.ts";
import { simulatedReviewJudge } from "../../engine/src/reviewJudge.ts";

const climber = (id: string, name: string): Spec => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" }] });
const weekday = (at: number) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "long" }).format(at);

async function probedPair() {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { inlineJudge: simulatedReviewJudge({ exceptions: false }) });
  await w.onboard("a", "b");
  w.propose(["a", "b"]);
  expect(await w.runUntil(() => w.probed("a") || w.probed("b"))).toBe(true);
  const id = w.probed("a") ? "a" : "b", other = id === "a" ? "b" : "a";
  expect(w.to(id).at(-1)?.body).toContain("Saturday 10am or Sunday 10am");
  return { w, id, other };
}

async function bookedDays(text: string) {
  const { w, id, other } = await probedPair();
  await w.say(id, text);
  expect(await w.runUntil(() => w.probed(other))).toBe(true);
  await w.say(other, "Yes");
  await w.run(3600_000);
  return w.meetings.map(m => weekday(m.at));
}

// spec/probeReply.md, "A yes that refuses the remainder as well does not book it": a yes that refuses
// named times still books the times that were not refused.
describe("probeReply: a stated conflict that names an offered day does not book that day", () => {
  test.each([
    "Sounds fun but I've got plans Saturday", "I'd love to, but I already have plans Saturday", "Sounds fun but I'll be away Saturday",
    "Yes but I'm working that Saturday", "Sure, but I'm booked that Saturday", "Yes, I've got a shift Saturday",
    "Sounds great, but I have a meeting at 10am Saturday",
  ])("%j books Sunday", async text => {
    expect(await bookedDays(text)).toEqual(["Sunday"]);
  });

  test.each([
    ["Sounds fun! Saturday works", "Saturday"], ["Sounds fun but I have plans Saturday", "Sunday"], ["Yes, I'll be free Saturday", "Saturday"],
    ["Yes, I've got no plans Saturday", "Saturday"],
  ])("%j books %s", async (text, day) => {
    expect(await bookedDays(text)).toEqual([day]);
  });

  // A bare clock next to a work conflict is not bound to a day (#888), so the member is asked again.
  test.each(["I've got a meeting Saturday, 10 is ok", "I'll be at work Saturday, 10 works"])("%j asks again", async text => {
    const { w, id, other } = await probedPair();
    const mark = w.mark();
    await w.say(id, text);
    expect(w.to(id, mark).map(s => s.meta.type)).toEqual(["question"]);
    expect(w.probed(other)).toBe(false);
    expect(w.meetings).toEqual([]);
  });
});
