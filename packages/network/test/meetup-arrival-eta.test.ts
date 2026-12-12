import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("parseArrivalText reads an ETA text", () => {
  test("an ETA with a duration is an en-route report", () => {
    expect(parseArrivalText("ETA 10 min")).toEqual({ state: "en_route", etaMinutes: 10 });
    expect(parseArrivalText("eta 15 mins")).toEqual({ state: "en_route", etaMinutes: 15 });
    expect(parseArrivalText("ETA: 10 minutes")).toEqual({ state: "en_route", etaMinutes: 10 });
    expect(parseArrivalText("my eta is 10 min")).toEqual({ state: "en_route", etaMinutes: 10 });
    expect(parseArrivalText("ETA ~5 min")).toEqual({ state: "en_route", etaMinutes: 5 });
    expect(parseArrivalText("eta about 20 minutes")).toEqual({ state: "en_route", etaMinutes: 20 });
    expect(parseArrivalText("omw, eta 10 min")).toEqual({ state: "en_route", etaMinutes: 10 });
    expect(parseArrivalText("ETA 1 hour")).toEqual({ state: "en_route", etaMinutes: 60 });
    expect(parseArrivalText("eta half an hour")).toEqual({ state: "en_route", etaMinutes: 30 });
    expect(parseArrivalText("eta 10m")).toEqual({ state: "en_route", etaMinutes: 10 });
  });

  test("a question about the ETA or an ETA without a unit is not a report", () => {
    expect(parseArrivalText("what's your eta?")).toBeUndefined();
    expect(parseArrivalText("ETA 10 min?")).toBeUndefined();
    expect(parseArrivalText("what is your ETA")).toBeUndefined();
    expect(parseArrivalText("ETA 15")).toBeUndefined();
    expect(parseArrivalText("beta 10 min")).toBeUndefined();
  });

  test("other arrival reports are unchanged", () => {
    expect(parseArrivalText("running 10 min late")).toEqual({ state: "late", etaMinutes: 10 });
    expect(parseArrivalText("be there in 10 min")).toEqual({ state: "en_route", etaMinutes: 10 });
    expect(parseArrivalText("on my way")).toEqual({ state: "en_route" });
  });
});
