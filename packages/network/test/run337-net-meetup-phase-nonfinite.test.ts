import { describe, expect, test } from "vitest";
import { evaluateMeetupPhase } from "../src/meetup-coord.ts";

describe("net-meetup-phase-nonfinite", () => {
  test("net-meetup-phase-nonfinite", () => {
    expect(evaluateMeetupPhase(NaN, 1000)).toBe("closed");
    expect(evaluateMeetupPhase(1000, NaN)).toBe("closed");
    expect(evaluateMeetupPhase(1000, Infinity)).toBe("closed");
  });
});
