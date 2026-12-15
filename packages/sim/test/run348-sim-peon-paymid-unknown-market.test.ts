import { describe, expect, test } from "vitest";
import { payMid } from "../src/apps/peon/skills.ts";

describe("sim-peon-paymid-unknown-market", () => {
  test("sim-peon-paymid-unknown-market", () => {
    { expect(() => payMid("software_engineer", 3, "atlantis" as never)).toThrow(/unknown market/); }
    { expect(payMid("software_engineer", 3)).toBe(140); expect(payMid("software_engineer", 3, "sf")).toBeCloseTo(156.8); }
  });
});
