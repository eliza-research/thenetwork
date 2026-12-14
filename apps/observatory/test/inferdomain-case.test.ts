import { describe, expect, test } from "vitest";
import { inferDomain } from "../src/apps.ts";

describe("inferDomain letter case", () => {
  test("a capitalised app or category names the same domain", () => {
    expect(inferDomain({ app: "Slop" })).toBe("dating");
    expect(inferDomain({ app: "PEON" })).toBe("business");
    expect(inferDomain({ category: "Romance" })).toBe("dating");
    expect(inferDomain({ category: "PROFESSIONAL" })).toBe("business");
    expect(inferDomain({ app: "friends", category: "social" })).toBe("friendship");
  });
});
