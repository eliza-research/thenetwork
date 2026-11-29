import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { Mini } from "./mini.ts";

const climber = (id: string, name: string) => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }] });

async function meetAndAnswer(w: Mini, feedback: string) {
  await w.onboard("a", "b");
  w.propose(["a", "b"]);
  await w.answerProbes(["a", "b"]);
  expect(w.meetings.length).toBe(1);
  await w.say("a", "Sounds good.");
  await w.say("b", "Sounds good.");
  await w.runUntil(() => w.to("a").some(s => s.meta.type === "reminder"), 12 * DAY);
  await w.say("a", "See you Saturday.");
  await w.say("b", "See you Saturday.");
  const asked = await w.runUntil(() => w.to("a").some(s => s.meta.type === "feedback_request"), 12 * DAY);
  expect(asked).toBe(true);
  await w.say("a", feedback);
  await w.say("b", feedback);
}

describe("repeat consent from feedback", () => {
  test("a comma-joined explicit request from both members offers a second encounter", async () => {
    const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")]);
    await meetAndAnswer(w, "It was great, I would meet again.");
    await w.answerProbes(["a", "b"]);
    expect(w.meetings.length).toBe(2);
  });

  test("a conditional request from both members offers nothing", async () => {
    const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")]);
    await meetAndAnswer(w, "It was great. If it works out, I would meet again.");
    await w.run(3 * DAY);
    expect(w.meetings.length).toBe(1);
  });
});
