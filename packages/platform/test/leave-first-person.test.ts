import { describe, expect, test } from "vitest";
import { detectKeyword, leaveTarget } from "../src/consent.ts";

describe("a first-person leave request leaves one app only", () => {
  test("direct requests name the app to leave", () => {
    for (const text of [
      "I want to leave love",
      "I'd like to leave love",
      "I need to leave love",
      "I want to quit love",
      "I want to unsubscribe from love",
      "can you remove me from the love app",
      "can you remove me from slop.date",
      "could you unsubscribe me from love",
    ]) {
      expect(leaveTarget(text), text).toBe("love");
      expect(detectKeyword(text), text).toBeUndefined();
    }
  });

  test("the bare form still leaves one app", () => {
    expect(leaveTarget("leave love")).toBe("love");
    for (const text of ["remove me from love", "can you remove me from career", "remove me from friendship please"]) {
      expect(leaveTarget(text), text).toBeUndefined();
      expect(detectKeyword(text), text).toBeUndefined();
    }
    expect(leaveTarget("unsubscribe from love now")).toBe("love");
  });

  test("negated, conditional, questioned and non-app forms leave nothing", () => {
    for (const text of [
      "I don't want to leave love",
      "I want to leave love if it gets worse",
      "should I leave love?",
      "can you leave love?",
      "could you leave friends?",
      "can you quit career?",
      "can you exit friends?",
      "I want to leave early",
      "I want to leave the party",
    ]) {
      expect(leaveTarget(text), text).toBeUndefined();
      expect(detectKeyword(text), text).toBeUndefined();
    }
  });

  test("a stop of every app still stops every app", () => {
    expect(detectKeyword("leave me alone")).toBe("stop");
    expect(detectKeyword("stop texting me")).toBe("stop");
    expect(leaveTarget("remove me from your list")).toBeUndefined();
    expect(detectKeyword("remove me from your list")).toBe("stop");
  });

  test("smart-apostrophe and explicit lane-alias leave requests stay app-scoped", () => {
    for (const [text, expected] of [
      ["I\u2019d like to leave dating", "love"],
      ["I\u2019d like to unsubscribe from dating", "love"],
      ["I\u2019d like to quit work", "career"],
      ["Id like to leave work", "career"],
      ["I\u2019d like to exit business", "career"],
      ["could you unsubscribe me from dating", "love"],
      ["leave dating", "love"],
      ["leave work", "career"],
    ] as const) {
      expect(leaveTarget(text), text).toBe(expected);
      expect(detectKeyword(text), text).toBeUndefined();
    }
    expect(leaveTarget("stop dating")).toBeUndefined();
    expect(leaveTarget("stop work")).toBeUndefined();
    expect(leaveTarget("quit the dating app")).toBeUndefined();
  });
});
