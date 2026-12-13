import { describe, expect, test } from "vitest";
import { initial, step } from "../../core/src/generated/groupFormation.ts";
import { chooseCircle, circleKey } from "../src/group.ts";
const circle = (members: string[]) => ({
  members,
  evidence: { size: members.length, lowestPairValue: 1, pairValueTotal: 1, pairCount: 1, standingLow: 0, standingHigh: 0, uncertaintyTotal: 0 },
  limits: { minimum: 2, maximum: 4, pairFloor: 0, parityBand: 1 },
}) as never;
describe("group circle deduplication", () => {
  test("a duplicated member keys and counts once", () => {
    expect(circleKey(["b", "a", "a"] as never)).toBe(circleKey(["a", "b"] as never));
    const searching = step(initial, { type: "startSearch", forcedEligible: true, hostRequired: false });
    expect(chooseCircle(searching, circle(["a", "a"]), false).phase).not.toBe("PrimaryChosen");
    expect(chooseCircle(searching, circle(["a", "b"]), false).phase).toBe("PrimaryChosen");
  });
});
