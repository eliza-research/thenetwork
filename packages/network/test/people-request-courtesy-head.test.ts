import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { Mini } from "./mini.ts";

const climber = (id: string, name: string) => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"] });

describe("courtesy-headed direct people requests", () => {
  test.each([
    "thanks, can you connect me with a photographer?",
    "thank you, can you introduce me to a climber?",
    "thanks, could you introduce me to a climber?",
    "thanks so much, would you connect me with a designer?",
    "thx, can you help me find a climbing partner?",
    "thanks, can you find me someone who likes hiking?",
    "thanks, can you connect me with a designer if she's free",
    "Thanks. Can you connect me with a photographer?",
    "Thank you. Could you introduce me to a climber?",
  ])("a courtesy head keeps a direct connect/introduce ask a people request: %s", (text) => {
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
    "thanks, don't connect me with anyone",
    "thanks, I don't want to meet anyone new",
  ])("a negated courtesy-headed ask stays out of people requests: %s", (text) => {
    expect(classify(text).kind).not.toBe("people_request");
  });

  test.each([
    ["can you connect me with a photographer?", "thanks, can you connect me with a photographer?"],
    ["could you introduce me to a climber?", "thanks, could you introduce me to a climber?"],
    ["Great. Can you connect me with a photographer?", "Great. Thanks, can you connect me with a photographer?"],
  ])("a courtesy-headed ask opens a request like the bare ask: %s", async (bare, headed) => {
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
