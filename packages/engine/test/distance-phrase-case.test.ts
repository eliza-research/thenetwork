import { describe, expect, test } from "vitest";
import { distancePhrase } from "../src/packs/dating/copy.ts";

describe("distancePhrase band casing", () => {
  test("capitalised, padded and blank bands render cleanly", () => {
    expect(distancePhrase("Under 2 mi")).toBe("under 2 mi away");
    expect(distancePhrase(" 2-5 mi ")).toBe("about 2-5 mi away");
    expect(distancePhrase("")).toBe("nearby");
    expect(distancePhrase("under 2 mi")).toBe("under 2 mi away");
  });
});
