import { describe, expect, test } from "vitest";
import { ChaosEngine, type ChaosRule } from "../src/chaos.ts";

const rule = (partial: Partial<ChaosRule> & Pick<ChaosRule, "id">): ChaosRule => ({
  service: "x", probability: 1, enabled: true,
  fault: { kind: "account_lock", accounts: [] },
  ...partial,
});
const activeIds = (chaos: ChaosEngine, nowMs: number) =>
  chaos.activeRulesFor("x", "/2/tweets", nowMs).map((r) => r.id);

describe("chaos rule window values", () => {
  test("a non-finite start, expiry or clock makes no rule active", () => {
    const chaos = new ChaosEngine();
    chaos.upsertRule(rule({ id: "nan-start", startsAtSimMs: Number.NaN }));
    chaos.upsertRule(rule({ id: "nan-expiry", expiresAtSimMs: Number.NaN }));
    chaos.upsertRule(rule({ id: "inf-start", startsAtSimMs: Number.POSITIVE_INFINITY }));
    chaos.upsertRule(rule({ id: "plain" }));
    expect(activeIds(chaos, 1_000)).toEqual(["plain"]);
    expect(activeIds(chaos, Number.NaN)).toEqual([]);
  });

  test("a finite window still opens and closes at its bounds", () => {
    const chaos = new ChaosEngine();
    chaos.upsertRule(rule({ id: "windowed", startsAtSimMs: 500, expiresAtSimMs: 1_500 }));
    expect(activeIds(chaos, 499)).toEqual([]);
    expect(activeIds(chaos, 500)).toEqual(["windowed"]);
    expect(activeIds(chaos, 1_500)).toEqual(["windowed"]);
    expect(activeIds(chaos, 1_501)).toEqual([]);
  });
});
