import { describe, expect, test } from "vitest";
import { distancePhrase } from "../src/packs/dating/copy.ts";

describe("eng-distance-phrase-blank", () => {
  test("eng-distance-phrase-blank", () => {
    expect(distancePhrase(" under 2 mi ")).toBe("under 2 mi away");
    expect(distancePhrase("Under 2 mi")).toBe("under 2 mi away");
    expect(distancePhrase("2-5 mi")).toBe("about 2-5 mi away");
    expect(distancePhrase("  ")).toBe("");
  });
});
