import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { Rng } from "../../core/src/rng.ts";
import { MissionsEngine } from "../src/missions.ts";

const engine = () => new MissionsEngine({ clock: new SimClock(Date.UTC(2026, 11, 1)), rng: new Rng("bandit-select") });

describe("selectBanditArm sanitisation", () => {
  test("a NaN reward rate cannot win by default", () => {
    expect(engine().selectBanditArm(
      [{ armId: "nan", rewardRate: Number.NaN }, { armId: "good", rewardRate: 0.9 }], 0,
    )).toBe("good");
  });

  test("duplicate arms keep the first entry's rate", () => {
    expect(engine().selectBanditArm(
      [{ armId: "a", rewardRate: 0.1 }, { armId: "a", rewardRate: 0.99 }, { armId: "b", rewardRate: 0.5 }], 0,
    )).toBe("b");
  });

  test("non-finite explore probability exploits", () => {
    expect(engine().selectBanditArm(
      [{ armId: "low", rewardRate: 0.1 }, { armId: "high", rewardRate: 0.9 }], Number.NaN,
    )).toBe("high");
  });
});
