import { describe, expect, test } from "vitest";
import { travelPresenceCommand } from "../service/travel-presence.ts";

const december13 = Date.UTC(2026, 11, 13, 17);
const dates = (text: string) => travelPresenceCommand(text, december13)?.dates;
const span = (text: string) => {
  const found = dates(text);
  return found && { from: found.from, to: found.to };
};

describe("travelPresenceCommand reads month/day dates", () => {
  test("a month/day range saves exact dates", () => {
    expect(span("I'll be in NYC 12/20-12/23")).toEqual({ from: "2026-12-20", to: "2026-12-24" });
    expect(span("I'll be in NYC 12/20 to 12/23")).toEqual({ from: "2026-12-20", to: "2026-12-24" });
    expect(span("I'll be in NYC from 12/20 to 12/23")).toEqual({ from: "2026-12-20", to: "2026-12-24" });
    expect(span("I'll be in NYC 12/20-23")).toEqual({ from: "2026-12-20", to: "2026-12-24" });
    expect(span("I'm in Chicago 2/3-2/7")).toEqual({ from: "2027-02-03", to: "2027-02-08" });
  });

  test("a range across the new year and an explicit year", () => {
    expect(span("I'll be in Miami 12/27-1/3")).toEqual({ from: "2026-12-27", to: "2027-01-04" });
    expect(span("I'm visiting SF 1/5/2027-1/9/2027")).toEqual({ from: "2027-01-05", to: "2027-01-10" });
    expect(span("I'm visiting SF 1/5/27 to 1/9/27")).toEqual({ from: "2027-01-05", to: "2027-01-10" });
  });

  test("an impossible, reversed or single date still asks for dates", () => {
    for (const text of [
      "I'll be in NYC 13/20-13/23",
      "I'll be in NYC 20/12-23/12",
      "I'll be in NYC 2/30-3/2",
      "I'll be in NYC 12/23-12/20",
      "I'll be in NYC 12/20",
      "I'll be in NYC 24/7",
    ]) expect(travelPresenceCommand(text, december13)).toEqual({ city: "nyc" });
  });

  test("month-name ranges are unchanged", () => {
    expect(span("I'll be in NYC Dec 20-23")).toEqual({ from: "2026-12-20", to: "2026-12-24" });
    expect(span("I'll be in LA Dec 28 - Jan 2")).toEqual({ from: "2026-12-28", to: "2027-01-03" });
  });
});
