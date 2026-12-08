import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { Mini } from "./mini.ts";

const climber = (id: string, name: string) => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"] });

describe("oops-headed direct people requests", () => {
  test.each([
    "oops, can you connect me with a photographer?",
    "oops, could you introduce me to a climber?",
    "oops, would you connect me with a designer?",
    "oops, can you help me find a climbing partner?",
    "oops, can you find me someone who likes hiking?",
    "oops, can you connect me with a designer if she's free",
    "Oops. Can you connect me with a photographer?",
    "Oops. Could you introduce me to a climber?",
    "oops! can you connect me with a photographer?",
    "oops can you connect me with a photographer?",
    "whoops, can you connect me with a photographer?",
    "whoops, could you introduce me to a climber?",
    "oops: can you connect me with a photographer?",
    "whoops: can you connect me with a photographer?",
    "oops:\tcan you connect me with a photographer?",
    "whoops:\tcan you connect me with a photographer?",
  ])("an oops head keeps a direct connect/introduce ask a people request: %s", (text) => {
    const r = classify(text);
    expect(r.kind).toBe("people_request");
    expect(r.directPeopleAsk).toBe(true);
  });

  test.each([
    "can you connect me with a photographer?",
    "could you introduce me to a climber?",
    "would you connect me with a designer?",
    "can you help me find a climbing partner?",
  ])("the bare ask already reads as a direct people request: %s", (text) => {
    const r = classify(text);
    expect(r.kind).toBe("people_request");
    expect(r.directPeopleAsk).toBe(true);
  });

  test.each([
    "oops, don't connect me with anyone",
    "oops, I don't want to meet anyone new",
    "oops: don't connect me with anyone",
  ])("a negated oops-headed ask stays out of people requests: %s", (text) => {
    expect(classify(text).kind).not.toBe("people_request");
  });

  test.each([
    ["can you connect me with a photographer?", "oops, can you connect me with a photographer?"],
    ["could you introduce me to a climber?", "oops, could you introduce me to a climber?"],
    ["Great. Can you connect me with a photographer?", "Great. Oops, can you connect me with a photographer?"],
    ["can you connect me with a photographer?", "oops: can you connect me with a photographer?"],
    ["can you connect me with a photographer?", "whoops:\tcan you connect me with a photographer?"],
  ])("an oops-headed ask opens a request like the bare ask: %s", async (bare, headed) => {
    const run = async (text: string) => {
      const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")]);
      await w.onboard("a", "b");
      const from = w.mark();
      await w.say("a", text);
      return { requests: w.net.exportState().requests.length, replies: w.to("a", from).map(s => s.body) };
    };
    const a = await run(bare);
    const b = await run(headed);
    expect(a.requests).toBe(1);
    expect(b.requests).toBe(1);
    expect(b.replies).toEqual(a.replies);
  });
});
