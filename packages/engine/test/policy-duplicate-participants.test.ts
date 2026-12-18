import { describe, expect, test } from "vitest";
import { fairnessMetrics, updateExposureDebt } from "../src/policy.ts";

const member = () => ({ m: { age: 30, state: "normal" }, newcomer: false, lowExposure: false, inviterRoot: "root" });
const world = () => ({
  ids: ["u1", "u2"], minors: new Set(), holds: new Set(),
  get: () => member(),
  cfg: { ageMin: 18, thresholds: { byState: { normal: 0.5 } }, selection: { exposureDebtCap: 2 } },
}) as never;
const selected = [{ s: { c: { participants: ["u1", "u1"], city: "nyc" }, score: 0.5, eligible: true } }] as never;

describe("policy duplicate participants", () => {
  test("fairness counts a duplicated participant once", () => {
    const metrics = fairnessMetrics(world(), selected, [] as never);
    expect(metrics.membersWithProposal).toBe(1);
    expect(metrics.maxPerMember).toBe(1);
  });
  test("exposure debt repays one unit and survives NaN prior", () => {
    const debt = updateExposureDebt(world(), { u1: Number.NaN, u2: 1 }, [] as never, selected);
    expect(debt.u1).toBeUndefined();
    expect(debt.u2).toBe(1);
    const repaid = updateExposureDebt(world(), { u1: 2 }, [] as never, selected);
    expect(repaid.u1).toBe(1);
  });
});
