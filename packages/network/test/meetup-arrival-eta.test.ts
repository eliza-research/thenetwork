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
    expect(parseArrivalText("my ETA is one and a quarter hours")).toEqual({ state: "en_route", etaMinutes: 75 });
    expect(parseArrivalText("ETA: 0.5 hours")).toEqual({ state: "en_route", etaMinutes: 30 });
    expect(parseArrivalText("omw, ETA an hour")).toEqual({ state: "en_route", etaMinutes: 60 });
  });

 
  test("an ETA hedged with 'around' is an en-route report", () => {
    expect(parseArrivalText("in around 20 minutes")).toEqual({ state: "en_route", etaMinutes: 20 });
    expect(parseArrivalText("around 20 minutes")).toEqual({ state: "en_route", etaMinutes: 20 });
    expect(parseArrivalText("around an hour")).toEqual({ state: "en_route", etaMinutes: 60 });
    expect(parseArrivalText("in around an hour")).toEqual({ state: "en_route", etaMinutes: 60 });
    expect(parseArrivalText("around half an hour")).toEqual({ state: "en_route", etaMinutes: 30 });
    expect(parseArrivalText("in around 20 minutes out")).toEqual({ state: "en_route", etaMinutes: 20 });
    expect(parseArrivalText("eta around 20 min")).toEqual({ state: "en_route", etaMinutes: 20 });
    expect(parseArrivalText("my eta is around 20 min")).toEqual({ state: "en_route", etaMinutes: 20 });
    expect(parseArrivalText("ETA: around 10 minutes")).toEqual({ state: "en_route", etaMinutes: 10 });
    expect(parseArrivalText("eta around an hour")).toEqual({ state: "en_route", etaMinutes: 60 });
    expect(parseArrivalText("I'll be there in around 20 minutes")).toEqual({ state: "en_route", etaMinutes: 20 });
    expect(parseArrivalText("be there in around 10 min")).toEqual({ state: "en_route", etaMinutes: 10 });
    expect(parseArrivalText("arriving in around 20 minutes")).toEqual({ state: "en_route", etaMinutes: 20 });
    expect(parseArrivalText("getting there in around 20 minutes")).toEqual({ state: "en_route", etaMinutes: 20 });
    expect(parseArrivalText("be there in like 20 minutes")).toEqual({ state: "en_route", etaMinutes: 20 });
    expect(parseArrivalText("ETA around 20 min?")).toBeUndefined();
    expect(parseArrivalText("around 20")).toBeUndefined();
  });

  test("a question about the ETA or an ETA without a unit is not a report", () => {
    expect(parseArrivalText("what's your eta?")).toBeUndefined();
    expect(parseArrivalText("ETA 10 min?")).toBeUndefined();
    expect(parseArrivalText("what is your ETA")).toBeUndefined();
    expect(parseArrivalText("ETA 15")).toBeUndefined();
    expect(parseArrivalText("beta 10 min")).toBeUndefined();
  });

  test.each([
    "Is your ETA 10 min",
    "ETA 10 min, right?",
    "Don't share my ETA 10 min",
    "My ETA is 10 min, please don't share",
    "Yesterday I said my ETA is 10 min",
    'She texted "ETA 10 min"',
    "If my ETA is 10 min, can I still come?",
    "Pizza ETA 10 min",
    "ETA 0 min",
    "ETA -5 min",
    "ETA 1234 hours",
    "ETA 1 hour 30 minutes",
  ])("does not announce an indirect or invalid ETA: %s", text => {
    expect(parseArrivalText(text)).toBeUndefined();
  });

  test("other arrival reports are unchanged", () => {
    expect(parseArrivalText("running 10 min late")).toEqual({ state: "late", etaMinutes: 10 });
    expect(parseArrivalText("be there in 10 min")).toEqual({ state: "en_route", etaMinutes: 10 });
    expect(parseArrivalText("on my way")).toEqual({ state: "en_route" });
  });
});
