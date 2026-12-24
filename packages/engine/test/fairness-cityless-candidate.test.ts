import { describe, expect, test } from "vitest";
import { fairnessMetrics } from "../src/policy.ts";

const member = () => ({
  m: { age: 30, state: "normal", homeCity: "nyc" },
  newcomer: false,
  lowExposure: false,
  inviterRoot: "root",
});
const world = () => ({
  ids: ["u1", "u2"],
  minors: new Set(),
  holds: new Set(),
  get: () => member(),
  cfg: { ageMin: 18 },
}) as never;
const selected = (city?: string) => [{
  s: { c: { participants: ["u1", "u2"], ...(city ? { city } : {}) }, score: 0.5, eligible: true },
}] as never;

describe("fairnessMetrics cityless candidate", () => {
  test("counts a candidate with no city under the participant home city", () => {
    expect(fairnessMetrics(world(), selected(), [] as never).byCity).toEqual({ nyc: 1 });
  });

  test("still counts a candidate under its stated city", () => {
    expect(fairnessMetrics(world(), selected("sf"), [] as never).byCity).toEqual({ sf: 1 });
  });
});
