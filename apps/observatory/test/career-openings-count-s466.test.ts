import { describe, expect, test } from "vitest";
import { businessProfile } from "../src/appProfile.ts";

const detail = (openings: string) => ({
  member: { id: "m1" },
  facets: [{ id: "f1", kind: "fact", value: "job", scope: "matchable",
    tags: ["career:entity:job", `career:openings:${openings}`] }],
  intents: [], opportunities: [],
}) as never;

describe("businessProfile openings", () => {
  test("a negative, fractional or hex openings tag states no headcount", () => {
    for (const bad of ["-2", "1.5", "0x10", "1e2", "", "9".repeat(400), "9007199254740993"]) {
      expect(businessProfile(detail(bad)).roles[0]).not.toHaveProperty("openings");
    }
  });
  test("a plain count is stated", () => {
    expect(businessProfile(detail("3")).roles[0]?.openings).toBe(3);
    expect(businessProfile(detail("0")).roles[0]?.openings).toBe(0);
  });
});
