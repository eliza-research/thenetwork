import { describe, expect, test } from "vitest";
import { Mini, type Spec } from "./mini.ts";
import { simulatedReviewJudge } from "../../engine/src/reviewJudge.ts";

const climber = (id: string, name: string): Spec => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" }] });
const weekday = (at: number) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "long" }).format(at);

async function replyToProbe(text: string) {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { inlineJudge: simulatedReviewJudge({ exceptions: false }) });
  await w.onboard("a", "b");
  w.propose(["a", "b"]);
  expect(await w.runUntil(() => w.probed("a") || w.probed("b"))).toBe(true);
  const id = w.probed("a") ? "a" : "b", other = id === "a" ? "b" : "a";
  expect(w.to(id).at(-1)?.body).toContain("Saturday 10am or Sunday 10am");
  await w.say(id, text);
  return { w, id, other };
}

async function bookedDays(text: string) {
  const { w, other } = await replyToProbe(text);
  expect(await w.runUntil(() => w.probed(other))).toBe(true);
  await w.say(other, "Yes");
  await w.run(3600_000);
  return w.meetings.map(m => weekday(m.at));
}

// spec/probeReply.md, Story "Make a choice about a proposed opportunity": the Network respects the times the member chose.
// "I don't have plans Saturday" negates the conflict, so the member is free that day, the same as "I have no plans Saturday".
describe("probeReply: a negated conflict before an offered day picks that day", () => {
  test.each([
    "Yes! I don't have plans Saturday", "Yes, I'm not working that Saturday", "Sure, I'm not busy Saturday",
    "Yes, I don't have to work on Saturday",
  ])("%j books Saturday", async text => {
    expect(await bookedDays(text)).toEqual(["Saturday"]);
  });

  test.each([
    ["Yes, I have no plans Saturday", "Saturday"], ["Yes, I have plans Saturday", "Sunday"], ["Sounds fun but I have plans Saturday", "Sunday"],
    ["Yes, but I can't do Saturday", "Sunday"], ["Yes, I don't think Saturday works", "Sunday"], ["Sounds fun! Saturday works", "Saturday"],
    ["Yes, I'm not busy Saturday but Sunday is out", "Saturday"],
    // A later refusal removes a day that only a negated conflict freed.
    ["Yes, I don't have plans Saturday or Sunday, but not Saturday", "Sunday"],
    ["Yes, I don't have plans Saturday or Sunday, but I can't do Sunday", "Saturday"],
  ])("%j books %s", async (text, day) => {
    expect(await bookedDays(text)).toEqual([day]);
  });

  test("a refusal of every freed day asks again and books nothing", async () => {
    const { w, id } = await replyToProbe("Yes, I don't have plans Saturday or Sunday, but I can't do Saturday or Sunday");
    await w.run(3600_000);
    expect(w.to(id).at(-1)?.body).toBe("Which of the offered times work for you? Reply with the letters or the times.");
    expect(w.meetings).toEqual([]);
  });
});
