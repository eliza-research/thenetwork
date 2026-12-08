import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { Mini } from "./mini.ts";

const climber = (id: string, name: string) => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"] });

describe("sorry-headed direct people requests", () => {
  test.each([
    "sorry, can you connect me with a photographer?",
    "sorry, could you introduce me to a climber?",
    "sorry, would you connect me with a designer?",
    "so sorry, can you connect me with a photographer?",
    "very sorry, could you introduce me to a climber?",
    "i'm sorry, can you connect me with a photographer?",
    "I am sorry, could you introduce me to a climber?",
    "sorry, can you help me find a climbing partner?",
    "sorry, can you find me someone who likes hiking?",
    "sorry, can you connect me with a designer if she's free",
    "Sorry. Can you connect me with a photographer?",
    "Sorry. Could you introduce me to a climber?",
    "sorry! can you connect me with a photographer?",
    "sorry can you connect me with a photographer?",
    "i'm so sorry, can you connect me with a photographer?",
    "I am very sorry, could you introduce me to a climber?",
    "I'm very sorry, can you connect me with a photographer?",
    "I am so sorry, could you introduce me to a climber?",
    "Sorry: can you connect me with a photographer?",
    "SORRY — can you connect me with a photographer?",
  ])("a sorry head keeps a direct connect/introduce ask a people request: %s", (text) => {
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
    "sorry, don't connect me with anyone",
    "sorry, I don't want to meet anyone new",
    "sorry: don't connect me with anyone",
  ])("a negated sorry-headed ask stays out of people requests: %s", (text) => {
    expect(classify(text).kind).not.toBe("people_request");
  });

  test.each([
    ["can you connect me with a photographer?", "sorry, can you connect me with a photographer?"],
    ["could you introduce me to a climber?", "sorry, could you introduce me to a climber?"],
    ["Great. Can you connect me with a photographer?", "Great. Sorry, can you connect me with a photographer?"],
    ["can you connect me with a photographer?", "I’m so sorry, can you connect me with a photographer?"],
    ["could you introduce me to a climber?", "I am very sorry, could you introduce me to a climber?"],
    ["can you connect me with a photographer?", "Sorry: can you connect me with a photographer?"],
  ])("a sorry-headed ask opens a request like the bare ask: %s", async (bare, headed) => {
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
