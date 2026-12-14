import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("parseArrivalText compound hour-and-minutes ETA", () => {
  test("a compound late ETA reads as the whole duration, like the group late-arrival parser", () => {
    expect(parseArrivalText("running 1 hour 15 minutes late")).toEqual({ state: "late", etaMinutes: 75 });
    expect(parseArrivalText("I'm running an hour and 5 minutes late")).toEqual({ state: "late", etaMinutes: 65 });
    expect(parseArrivalText("I'm running 1 hour 30 minutes late")).toEqual({ state: "late", etaMinutes: 90 });
    expect(parseArrivalText("running one hour fifteen minutes late")).toEqual({ state: "late", etaMinutes: 75 });
  });

  test("a compound en-route ETA reads as the whole duration", () => {
    expect(parseArrivalText("be there in 1 hour 15 minutes")).toEqual({ state: "en_route", etaMinutes: 75 });
  });

  test("plain and fraction ETAs are unchanged", () => {
    expect(parseArrivalText("running 10 min late")).toEqual({ state: "late", etaMinutes: 10 });
    expect(parseArrivalText("running an hour and a half late")).toEqual({ state: "late", etaMinutes: 90 });
    expect(parseArrivalText("ETA 1 hour 30 minutes")).toBeUndefined();
  });
});
