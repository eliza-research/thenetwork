import { describe, expect, test } from "vitest";
import { inferDomain } from "../src/apps.ts";

describe("inferDomain", () => {
  test("a padded or capitalized app or category names its domain", () => {
    expect(inferDomain({ app: " Love " })).toBe("love");
    expect(inferDomain({ category: "Romance" })).toBe("love");
    expect(inferDomain({ app: "CAREER" })).toBe("career");
    expect(inferDomain({ category: " professional " })).toBe("career");
    expect(inferDomain({ generator: " career_x" })).toBe("career");
    expect(inferDomain({ generator: "love_x" })).toBe("love");
  });

  test("nothing naming a domain still reads as friendship", () => {
    expect(inferDomain({})).toBe("friendship");
    expect(inferDomain({ app: "ntwrk", category: "social" })).toBe("friendship");
  });
});
