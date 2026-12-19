import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { Mini } from "./mini.ts";

describe("people request reading", () => {
  test("reads a looking-to-meet people ask as a people request", () => {
    for (const sample of [
      "looking to meet new people",
      "I'm looking to meet new people",
      "looking to meet people",
      "I'm looking to meet new people in Brooklyn",
      "I'm looking to meet someone around Greenpoint",
    ]) {
      const r = classify(sample);
      expect(r.kind, sample).toBe("people_request");
    }
  });

  test("keeps a deadline and a negated ask out of people requests", () => {
    for (const sample of [
      "looking to meet the deadline",
      "I'm not looking to meet anyone right now",
      "I'm not looking to meet new people right now",
    ]) {
      expect(classify(sample).kind, sample).not.toBe("people_request");
    }
  });

  test("keeps asks that are not the sender's own present people ask out", () => {
    for (const sample of [
      "My sister is looking to meet new people, can she join?",
      "looking for folks to fill out my survey",
      "we're looking to meet someone from your team about the invoice",
      "I was looking to meet people but honestly I'm too busy now",
      "looking for others' opinions on my resume",
      "looking to meet someone's expectations at work",
      "looking to meet someone to talk about the contract",
      "I'm looking to meet someone at the bank tomorrow about my loan",
      "looking to meet someone in person to hand over the keys",
      "looking for some people in my building who took my package",
      "I don't want a new friendship",
      "I made a new friendship at work",
      "My sister needs a new friendship",
    ]) {
      expect(classify(sample).kind, sample).not.toBe("people_request");
    }
  });

  test("keeps the people asks it already reads", () => {
    for (const sample of [
      "I want to meet new people",
      "looking for someone to hang out with",
      "looking to meet new friends",
      "I could use new friends",
      "I could use a new friendship",
      "looking for a new friendship",
      "a new friendship would be great",
      "I need a new friendship here",
    ]) {
      expect(classify(sample).kind, sample).toBe("people_request");
    }
  });

  test.each([
    ["I could use new friends", 1],
    ["Just moved here. New friends would be great", 1],
    ["I made some new friends at work", 0],
    ["My sister could use new friends", 0],
    ["I could use a new friendship", 1],
    ["looking for a new friendship", 1],
    ["A new friendship would be great", 1],
    ["I need a new friendship here", 1],
    ["I don't want a new friendship", 0],
    ["I made a new friendship at work", 0],
    ["My sister needs a new friendship", 0],
  ] as const)("people requests opened by \"%s\" (expected %i)", async (message, expected) => {
    const world = new Mini([{ id: "member", name: "Member", age: 30 }]);
    await world.onboard("member");
    const count = () => world.net.exportState().requests.filter(r => r.memberId === "member" && r.kind === "people").length;
    const before = count();
    await world.say("member", message);
    expect(count() - before, message).toBe(expected);
  });
});
