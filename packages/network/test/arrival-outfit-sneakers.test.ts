import { describe, expect, it } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";
describe("parseArrivalText outfit footwear", () => {
  it("reads coloured footwear as the outfit cue", () => {
    expect(parseArrivalText("I'm here, red sneakers")).toEqual({ state: "arrived", safeOutfitCue: "red sneakers" });
    expect(parseArrivalText("I'm here, black boots")).toEqual({ state: "arrived", safeOutfitCue: "black boots" });
    expect(parseArrivalText("I'm here, blue jacket")).toEqual({ state: "arrived", safeOutfitCue: "blue jacket" });
  });
  it("controls: no outfit wording, no cue", () => {
    expect(parseArrivalText("I'm here")).toEqual({ state: "arrived" });
  });
});
