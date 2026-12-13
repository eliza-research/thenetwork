import { describe, expect, it } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";
describe("parseArrivalText outfit colours", () => {
  it("reads the added colours as the outfit cue", () => {
    expect(parseArrivalText("I'm here, teal jacket")).toEqual({ state: "arrived", safeOutfitCue: "teal jacket" });
    expect(parseArrivalText("I'm here, coral dress")).toEqual({ state: "arrived", safeOutfitCue: "coral dress" });
    expect(parseArrivalText("I'm here, lavender sweater")).toEqual({ state: "arrived", safeOutfitCue: "lavender sweater" });
    expect(parseArrivalText("I'm here, red jacket")).toEqual({ state: "arrived", safeOutfitCue: "red jacket" });
  });
  it("controls: a colour with no item names no cue", () => {
    expect(parseArrivalText("I'm here, teal")).toEqual({ state: "arrived" });
  });
});
