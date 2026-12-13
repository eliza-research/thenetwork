import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("parseArrivalText reads an 'a few minutes' ETA", () => {
  test("a few minutes as a direct ETA is an en-route report", () => {
    expect(parseArrivalText("ETA a few minutes")).toEqual({ state: "en_route" });
    expect(parseArrivalText("eta a few minutes")).toEqual({ state: "en_route" });
    expect(parseArrivalText("ETA: a few minutes")).toEqual({ state: "en_route" });
    expect(parseArrivalText("my eta is a few minutes")).toEqual({ state: "en_route" });
    expect(parseArrivalText("eta about a few minutes")).toEqual({ state: "en_route" });
    expect(parseArrivalText("ETA a few min")).toEqual({ state: "en_route" });
  });

  test("a few minutes in a be-there or away ETA is an en-route report", () => {
    expect(parseArrivalText("I'll be there in a few minutes")).toEqual({ state: "en_route" });
    expect(parseArrivalText("be there in a few minutes")).toEqual({ state: "en_route" });
    expect(parseArrivalText("arriving in a few minutes")).toEqual({ state: "en_route" });
    expect(parseArrivalText("getting there in a few minutes")).toEqual({ state: "en_route" });
    expect(parseArrivalText("in a few minutes")).toEqual({ state: "en_route" });
    expect(parseArrivalText("a few minutes")).toEqual({ state: "en_route" });
    expect(parseArrivalText("I'm a few minutes away")).toEqual({ state: "en_route" });
    expect(parseArrivalText("a few minutes away")).toEqual({ state: "en_route" });
  });

  test("a question or an ETA without a usable amount is not a report", () => {
    expect(parseArrivalText("will you be there in a few minutes?")).toBeUndefined();
    expect(parseArrivalText("ETA a few minutes?")).toBeUndefined();
    expect(parseArrivalText("Is your ETA a few minutes")).toBeUndefined();
    expect(parseArrivalText("ETA a few minutes, right?")).toBeUndefined();
    expect(parseArrivalText('She texted "ETA a few minutes"')).toBeUndefined();
    expect(parseArrivalText("ETA a few")).toBeUndefined();
    expect(parseArrivalText("ETA a few hours")).toBeUndefined();
  });

  test("other arrival reports are unchanged", () => {
    expect(parseArrivalText("running a few minutes late")).toEqual({ state: "late" });
    expect(parseArrivalText("ETA 10 min")).toEqual({ state: "en_route", etaMinutes: 10 });
    expect(parseArrivalText("on my way")).toEqual({ state: "en_route" });
  });
});
