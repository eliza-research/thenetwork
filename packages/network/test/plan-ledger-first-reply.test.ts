import { describe, expect, test } from "vitest";
import type { MemberId } from "@thenetwork/core";
import { planLedger } from "../src/plans.ts";

describe("planLedger first reply", () => {
  test("repliedAt is the earliest reply after the invite, whatever order replies arrive in", () => {
    const [entry] = planLedger("m1" as MemberId, [1_000], [5_000, 2_000, 500]);
    expect(entry?.repliedAt).toBe(2_000);
  });

  test("an invite with no later reply carries no repliedAt", () => {
    const [entry] = planLedger("m1" as MemberId, [1_000], [500]);
    expect(entry).not.toHaveProperty("repliedAt");
  });
});
