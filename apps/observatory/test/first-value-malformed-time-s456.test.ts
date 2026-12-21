import { describe, expect, it } from "vitest";
import { firstValue } from "../src/health.ts";
import type { ObsRequest } from "../src/types.ts";

const request = (fulfilledAt: number | undefined): ObsRequest => ({
  id: "r1", memberId: "member-a" as ObsRequest["memberId"], kind: "people", category: "x",
  label: "find a tennis partner", outcome: "fulfilled", tries: 1, openedAt: 1000, ageHours: 0,
  ...(fulfilledAt !== undefined ? { fulfilledAt } : {}),
});

describe("firstValue with a malformed fulfilled time", () => {
  it("falls back to when the request opened instead of dropping the outcome", () => {
    expect(firstValue([], [request(Number.NaN)]).get("member-a" as never)).toBe(1000);
    expect(firstValue([], [request(Number.POSITIVE_INFINITY)]).get("member-a" as never)).toBe(1000);
  });
  it("a real fulfilled time still wins, and a missing one still falls back", () => {
    expect(firstValue([], [request(2000)]).get("member-a" as never)).toBe(2000);
    expect(firstValue([], [request(undefined)]).get("member-a" as never)).toBe(1000);
  });
});
