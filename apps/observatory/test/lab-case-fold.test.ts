import { describe, expect, test } from "vitest";
import { validateLab } from "../src/lab.ts";

describe("lab request casing", () => {
  test("capitalised arms and app read as the lab run they name", () => {
    expect(validateLab({ arms: ["Consent", "PUSH_V2"], seeds: [1], days: 3, app: "SLOP" }))
      .toEqual({ arms: ["consent", "push_v2"], seeds: [1], days: 3, app: "slop" });
    expect(validateLab({ arms: ["consent", "CONSENT"], seeds: [1, 1], days: 3 }))
      .toMatchObject({ arms: ["consent"], seeds: [1] });
  });

  test("unknown arms and apps are still refused", () => {
    expect(validateLab({ arms: ["bogus"], seeds: [1], days: 3 })).toContain("arms");
    expect(validateLab({ arms: ["consent"], seeds: [1], days: 3, app: "bogus" })).toContain("app");
  });
});
