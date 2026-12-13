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

  test("a look-alike spelling of a stop still stops every app", () => {
    for (const text of ["st\u043ep texting me", "please st\u043ep texting me", "d\u043en't text me", "st0p texting me", "s t o p texting me", "un5ubscribe me", "no m\u043ere texts", "p\u0430ra"]) {
      expect(detectKeyword(text), text).toBe("stop");
      expect(leaveTarget(text), text).toBeUndefined();
    }
    expect(leaveTarget("l\u0435ave slop.date")).toBe("slop");
    expect(detectKeyword("l\u0435ave slop.date")).toBeUndefined();
    expect(leaveTarget("un5ubscribe from peon")).toBe("peon");
    expect(detectKeyword("un5ubscribe from peon")).toBeUndefined();
  });

  test("a stop of every app still stops every app", () => {
    expect(detectKeyword("leave me alone")).toBe("stop");
    expect(detectKeyword("stop texting me")).toBe("stop");
    expect(leaveTarget("remove me from your list")).toBeUndefined();
    expect(detectKeyword("remove me from your list")).toBe("stop");
  });
});
