import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { Mini } from "./mini.ts";

const climber = (id: string, name: string) => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"] });

describe("greeting-headed direct people requests", () => {
  test.each([
    "hey, can you connect me with a photographer?",
    "hi, could you introduce me to a climber?",
    "hello, can you introduce me to someone who climbs?",
    "hey, would you connect me with a designer?",
    "hi, can you help me find a climbing partner?",
    "hello, can you find me someone who likes hiking?",
    "hey there, can you connect me with a photographer?",
    "hi there, could you introduce me to a climber?",
    "hello there, can you connect me with a designer?",
    "good morning, can you connect me with a photographer?",
    "good afternoon, could you introduce me to a climber?",
    "good evening, can you connect me with a photographer?",
    "hey, can you connect me with a designer if she's free",
    "Hey, can you connect me with a photographer?",
    "hey can you connect me with a photographer?",
    "hello there can you connect me with a photographer?",
    "hey! can you connect me with a photographer?",
    "hey. can you connect me with a photographer?",
    "hey: can you connect me with a photographer?",
    "hey\tcan you connect me with a photographer?",
  ])("a greeting head keeps a direct connect/introduce ask a people request: %s", (text) => {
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
    "hey, don't connect me with anyone",
    "hi, I don't want to meet anyone new",
    "good morning, don't connect me with anyone",
  ])("a negated greeting-headed ask stays out of people requests: %s", (text) => {
    expect(classify(text).kind).not.toBe("people_request");
  });

  test.each([
    "hey, I met a photographer yesterday",
    "hi, I love climbing",
    "hello, the photographer was great",
    "hey, can you remind me to call mom?",
  ])("a greeting-headed non-ask stays out of people requests: %s", (text) => {
    const r = classify(text);
    expect(r.kind).not.toBe("people_request");
    expect(r.directPeopleAsk).not.toBe(true);
  });

  test.each([
    ["can you connect me with a photographer?", "hey, can you connect me with a photographer?"],
    ["could you introduce me to a climber?", "hi, could you introduce me to a climber?"],
    ["Great. Can you connect me with a photographer?", "Great. Hey, can you connect me with a photographer?"],
  ])("a greeting-headed ask opens a request like the bare ask: %s", async (bare, headed) => {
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
