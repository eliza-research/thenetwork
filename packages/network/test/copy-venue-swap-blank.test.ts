import { describe, expect, test } from "vitest";
import { copy } from "../src/copy.ts";

describe("venue swap copy blank slots", () => {
  test("blank slots fall back or drop, real slots are kept", () => {
    expect(copy.venueSwapProposed(" ", " ")).toContain("how about another spot instead?");
    expect(copy.venueSwapProposed("the cafe", "the park")).toContain("how about the cafe in the park instead?");
    expect(copy.arrivalRelayed(" ")).toBe("Got it — I've passed that along.");
    expect(copy.arrivalRelayed("running late")).toContain("updated them (running late)");
  });
});
