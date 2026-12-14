import { describe, expect, test } from "vitest";
import { payMid } from "../src/apps/peon/skills.ts";

describe("sim-paymid-seniority-clamp", () => {
  test("sim-paymid-seniority-clamp", () => {
    expect(payMid("software_engineer", 6)).toBe(203);
    expect(payMid("software_engineer", 0)).toBeCloseTo(100.8);
    expect(payMid("software_engineer", 3)).toBe(140);
  });
});
