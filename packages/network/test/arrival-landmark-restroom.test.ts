import { describe, expect, it } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";
describe("parseArrivalText restroom landmark", () => {
  it("reads by-the-restroom as the spot landmark", () => {
    expect(parseArrivalText("I'm here by the restroom")).toEqual({ state: "arrived", spotLandmark: "by the restroom" });
    expect(parseArrivalText("I'm here near the bathroom")).toEqual({ state: "arrived", spotLandmark: "near the bathroom" });
    expect(parseArrivalText("I'm here by the entrance")).toEqual({ state: "arrived", spotLandmark: "by the entrance" });
  });
  it("controls: no landmark wording, no landmark", () => {
    expect(parseArrivalText("I'm here")).toEqual({ state: "arrived" });
  });
});
