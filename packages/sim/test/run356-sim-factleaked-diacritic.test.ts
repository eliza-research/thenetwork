import { describe, expect, test } from "vitest";
import { factLeaked } from "../src/scenario.ts";

describe("sim-factleaked-diacritic", () => {
  test("sim-factleaked-diacritic", () => {
    { expect(factLeaked("café divorce proceedings pending", "the cafe divorce proceedings came up")).toBe(true); }
    { expect(factLeaked("going through a divorce", "going through a divorce")).toBe(true); expect(factLeaked("going through a divorce", "lovely weather today")).toBe(false); }
  });
});
