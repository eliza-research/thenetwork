import { expect, test } from "vitest";
import { firstValue } from "../src/health.ts";
import type { ObsRequest } from "../src/types.ts";

const request = (outcome: ObsRequest["outcome"], openedAt: number, fulfilledAt?: number): ObsRequest => ({
  id: `${outcome}-${openedAt}`,
  memberId: "member-1",
  kind: "plans",
  category: "hobby",
  label: "a social request",
  outcome,
  tries: 1,
  openedAt,
  ageHours: 0,
  ...(fulfilledAt === undefined ? {} : { fulfilledAt }),
});

test("a booked request counts as first value, like a fulfilled one", () => {
  expect(firstValue([], [request("booked", 100, 250)]).get("member-1")).toBe(250);
  // A booked row without a fulfilment stamp falls back to when it opened,
  // matching the fulfilled branch.
  expect(firstValue([], [request("booked", 100)]).get("member-1")).toBe(100);
  // The earliest value wins across outcomes.
  expect(
    firstValue([], [request("fulfilled", 100, 900), request("booked", 100, 250)]).get("member-1"),
  ).toBe(250);
  // Waiting outcomes are still not value.
  expect(firstValue([], [request("open", 100), request("none", 100)]).size).toBe(0);
});
