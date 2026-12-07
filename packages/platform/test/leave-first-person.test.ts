import { describe, expect, test } from "vitest";
import { detectKeyword, leaveTarget } from "../src/consent.ts";

describe("a first-person leave request leaves one app only", () => {
  test("direct requests name the app to leave", () => {
    for (const text of [
      "I want to leave slop",
      "I'd like to leave slop",
      "I need to leave slop",
      "I want to quit slop",
      "I want to unsubscribe from slop",
      "can you remove me from slop",
      "could you unsubscribe me from slop",
    ]) {
      expect(leaveTarget(text), text).toBe("slop");
      expect(detectKeyword(text), text).toBeUndefined();
    }
  });

  test("the bare form still leaves one app", () => {
    expect(leaveTarget("leave slop")).toBe("slop");
    expect(leaveTarget("unsubscribe from slop now")).toBe("slop");
  });

  test("a polite frame still leaves one app only", () => {
    for (const text of [
      "thanks, leave slop",
      "thank you, remove me from slop",
      "thanks so much, unsubscribe me from slop",
      "thank you, please remove me from slop",
      "leave slop thank you so much",
      "remove me from slop thanks a lot",
      "would you please remove me from slop",
      "would you unsubscribe me from slop",
    ]) {
      expect(leaveTarget(text), text).toBe("slop");
      expect(detectKeyword(text), text).toBeUndefined();
    }
  });

  test("negated, conditional, questioned and non-app forms leave nothing", () => {
    for (const text of [
      "I don't want to leave slop",
      "I want to leave slop if it gets worse",
      "should I leave slop?",
      "can you leave slop?",
      "could you leave friends?",
      "can you quit peon?",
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
});
