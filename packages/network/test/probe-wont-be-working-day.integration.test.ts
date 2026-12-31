import { describe, expect, test } from "vitest";
import { Mini, type Spec } from "./mini.ts";
import { simulatedReviewJudge } from "../../engine/src/reviewJudge.ts";

const climber = (id: string, name: string): Spec => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" }] });
const weekday = (at: number) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "long" }).format(at);

async function bookedDays(text: string) {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { inlineJudge: simulatedReviewJudge({ exceptions: false }) });
  await w.onboard("a", "b");
  w.propose(["a", "b"]);
  expect(await w.runUntil(() => w.probed("a") || w.probed("b"))).toBe(true);
  const id = w.probed("a") ? "a" : "b", other = id === "a" ? "b" : "a";
  expect(w.to(id).at(-1)?.body).toContain("Saturday 10am or Sunday 10am");
  await w.say(id, text);
  if (await w.runUntil(() => w.probed(other))) await w.say(other, "Yes");
  await w.run(3600_000);
  return w.meetings.map(m => weekday(m.at));
}

// spec/probeReply.md, Story "Make a choice about a proposed opportunity": the Network respects the member's actual answer and the times they chose.
// "I won't be working Saturday" says the member is free that day, the same as "I have no plans Saturday". It is not a refusal of the offer.
describe("probeReply: a negated future conflict is not a refusal", () => {
  test.each([
    "Yes, I won't be working Saturday", "Sounds fun, I won't be busy Saturday", "Yes! I won't have plans Saturday", "Sure, I won't have to work on Saturday",
    "Yes, I will not be working Saturday", "Sounds fun, I will not be busy Saturday", "Yes! We will not have plans Saturday",
  ])("%j books Saturday", async text => {
    expect(await bookedDays(text)).toEqual(["Saturday"]);
  });

  test.each([
    ["Yes, I have no plans Saturday", ["Saturday"]], ["Sounds fun but I have plans Saturday", ["Sunday"]], ["Yes, but I can't do Saturday", ["Sunday"]],
    ["I won't be able to make it", []], ["Sounds fun but I won't make it", []], ["I won't be there", []], ["That won't work for me", []],
    ["I will not be able to make it", []], ["That will not be working for me", []], ["No, I will not be working with them", []],
    ["Yes, I won't have a shift at 11 am", []],
  ])("%j books %j", async (text, days) => {
    expect(await bookedDays(text)).toEqual(days);
  });
});
