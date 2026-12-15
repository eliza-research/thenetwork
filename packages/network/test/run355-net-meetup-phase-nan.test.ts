import { describe, expect, test } from "vitest";
import { evaluateMeetupPhase } from "../src/meetup-coord.ts";

describe("net-meetup-phase-nan", () => {
  test("net-meetup-phase-nan", () => {
    expect(evaluateMeetupPhase(Number.NaN, 1000)).toBe("closed");
    expect(evaluateMeetupPhase(1000, Number.NaN)).toBe("closed");
    expect(evaluateMeetupPhase(1000, 1000, true)).toBe("closed");
  });
});
