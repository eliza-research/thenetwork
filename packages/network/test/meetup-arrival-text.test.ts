import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("parseArrivalText reads an hour and a half", () => {
  test("late reports keep the half hour", () => {
    expect(parseArrivalText("running an hour and a half late")).toEqual({ state: "late", etaMinutes: 90 });
    expect(parseArrivalText("running 1 and a half hours late")).toEqual({ state: "late", etaMinutes: 90 });
    expect(parseArrivalText("running two and a half hours late")).toEqual({ state: "late", etaMinutes: 90 });
    expect(parseArrivalText("I'll be an hour and a half late")).toEqual({ state: "late", etaMinutes: 90 });
    expect(parseArrivalText("late by an hour and a half")).toEqual({ state: "late", etaMinutes: 90 });
  });

  test("en-route reports keep the half hour", () => {
    expect(parseArrivalText("be there in an hour and a half")).toEqual({ state: "en_route", etaMinutes: 90 });
    expect(parseArrivalText("be there in 2 and a half hours")).toEqual({ state: "en_route", etaMinutes: 90 });
    expect(parseArrivalText("in an hour and a half")).toEqual({ state: "en_route", etaMinutes: 90 });
  });

  test("whole-hour and minute ETAs are unchanged", () => {
    expect(parseArrivalText("running half an hour late")).toEqual({ state: "late", etaMinutes: 30 });
    expect(parseArrivalText("running an hour late")).toEqual({ state: "late", etaMinutes: 60 });
    expect(parseArrivalText("running 10 min late")).toEqual({ state: "late", etaMinutes: 10 });
    expect(parseArrivalText("in 2 hours")).toEqual({ state: "en_route", etaMinutes: 90 });
  });
});

describe("parseArrivalText reads an hour and a quarter", () => {
  test("late reports keep the quarter hour", () => {
    expect(parseArrivalText("running an hour and a quarter late")).toEqual({ state: "late", etaMinutes: 75 });
    expect(parseArrivalText("running 1 and a quarter hours late")).toEqual({ state: "late", etaMinutes: 75 });
    expect(parseArrivalText("running two and a quarter hours late")).toEqual({ state: "late", etaMinutes: 90 });
    expect(parseArrivalText("I'll be an hour and a quarter late")).toEqual({ state: "late", etaMinutes: 75 });
    expect(parseArrivalText("late by an hour and a quarter")).toEqual({ state: "late", etaMinutes: 75 });
  });

  test("en-route reports keep the quarter hour", () => {
    expect(parseArrivalText("be there in an hour and a quarter")).toEqual({ state: "en_route", etaMinutes: 75 });
    expect(parseArrivalText("be there in 2 and a quarter hours")).toEqual({ state: "en_route", etaMinutes: 90 });
    expect(parseArrivalText("in an hour and a quarter")).toEqual({ state: "en_route", etaMinutes: 75 });
  });

  test("spelled-out quarter hours are rewritten", () => {
    expect(parseArrivalText("running ten and a quarter hours late")).toEqual({ state: "late", etaMinutes: 90 });
  });
});
