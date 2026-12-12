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
  });

  test("a question, a denial or other text is not a report", () => {
    expect(parseArrivalText("running a bit late?")).toBeUndefined();
    expect(parseArrivalText("are you running a bit late")).toBeUndefined();
    expect(parseArrivalText("not running a bit late")).toBeUndefined();
    expect(parseArrivalText("it's a bit late for coffee")).toBeUndefined();
  });

  test("other late reports are unchanged", () => {
    expect(parseArrivalText("running a few minutes late")).toEqual({ state: "late" });
    expect(parseArrivalText("running 10 min late")).toEqual({ state: "late", etaMinutes: 10 });
    expect(parseArrivalText("I'll be 10 minutes late")).toEqual({ state: "late", etaMinutes: 10 });
  });
});
