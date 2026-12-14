import { describe, expect, test } from "vitest";
import { payMid } from "../src/apps/peon/skills.ts";

describe("sim-peon-paymid-unknown-family", () => {
  test("sim-peon-paymid-unknown-family", () => {
    expect(() => payMid("astronaut", 3)).toThrow(/unknown job family astronaut/);
    expect(payMid("software_engineer", 3)).toBe(140); expect(payMid("software_engineer", 3, "sf")).toBeCloseTo(156.8);
  });
});
