import { describe, expect, test } from "vitest";
import { distancePhrase } from "../src/packs/love/copy.ts";

describe("distancePhrase", () => {
  test("an under band reads as itself, however it is capitalised or padded", () => {
    expect(distancePhrase("under 2 mi")).toBe("under 2 mi away");
    expect(distancePhrase("Under 2 mi")).toBe("Under 2 mi away");
    expect(distancePhrase("  under   2 mi  ")).toBe("under 2 mi away");
  });
  test("a ranged band still reads as about", () => {
    expect(distancePhrase("2-5 mi")).toBe("about 2-5 mi away");
    expect(distancePhrase(" 25+ mi ")).toBe("about 25+ mi away");
  });
});
