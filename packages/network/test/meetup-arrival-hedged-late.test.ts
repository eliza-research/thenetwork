import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("parseArrivalText reads a hedged late report", () => {
  test("a bit or a little late is a late report", () => {
    expect(parseArrivalText("running a bit late")).toEqual({ state: "late" });
    expect(parseArrivalText("I'm running a bit late")).toEqual({ state: "late" });
    expect(parseArrivalText("running a little late")).toEqual({ state: "late" });
    expect(parseArrivalText("running a little bit late")).toEqual({ state: "late" });
    expect(parseArrivalText("running a bit behind")).toEqual({ state: "late" });
    expect(parseArrivalText("I'll be a bit late")).toEqual({ state: "late" });
    expect(parseArrivalText("gonna be a little late")).toEqual({ state: "late" });
    expect(parseArrivalText("sorry, running a bit late, 10 min")).toEqual({ state: "late", etaMinutes: 10 });
    expect(parseArrivalText("running a bit late, an hour and 15 minutes")).toEqual({ state: "late", etaMinutes: 75 });
  });

  test("a hedged 'a few minutes late' is a late report", () => {
    expect(parseArrivalText("running around a few minutes late")).toEqual({ state: "late" });
    expect(parseArrivalText("I'll be a few minutes late")).toEqual({ state: "late" });
    expect(parseArrivalText("I'll be around a few minutes late")).toEqual({ state: "late" });
    expect(parseArrivalText("I'll be about a few minutes late")).toEqual({ state: "late" });
    expect(parseArrivalText("I'll be like a few minutes late")).toEqual({ state: "late" });
    expect(parseArrivalText("gonna be around a few minutes late")).toEqual({ state: "late" });
    expect(parseArrivalText("gonna be about a few minutes late")).toEqual({ state: "late" });
    expect(parseArrivalText("late by around 20 minutes")).toEqual({ state: "late", etaMinutes: 20 });
    expect(parseArrivalText("late by about 20 minutes")).toEqual({ state: "late", etaMinutes: 20 });
    expect(parseArrivalText("late by like 20 minutes")).toEqual({ state: "late", etaMinutes: 20 });
  });

  test("a question, a denial or other text is not a report", () => {
    expect(parseArrivalText("running a bit late?")).toBeUndefined();
    expect(parseArrivalText("are you running a bit late")).toBeUndefined();
    expect(parseArrivalText("not running a bit late")).toBeUndefined();
    expect(parseArrivalText("it's a bit late for coffee")).toBeUndefined();
  });

  test.each([
    "Is Ben running a bit late",
    "I’ll be a bit late, 15 min?",
    "I was running a bit late",
    "Don't tell anyone I'm running a bit late",
    "I’ll be a little late, don’t tell anyone",
    "She is running a bit late",
    "She said “I'll be a little late”",
    "If I’m running a bit late, can I still go?",
    "My rent is going to be a bit late",
  ])("does not announce someone else's delay or a private message: %s", text => {
    expect(parseArrivalText(text)).toBeUndefined();
  });

  test("other late reports are unchanged", () => {
    expect(parseArrivalText("running a few minutes late")).toEqual({ state: "late" });
    expect(parseArrivalText("running 10 min late")).toEqual({ state: "late", etaMinutes: 10 });
    expect(parseArrivalText("I'll be 10 minutes late")).toEqual({ state: "late", etaMinutes: 10 });
  });
});
