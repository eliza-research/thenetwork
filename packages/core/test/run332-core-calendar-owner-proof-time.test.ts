import { describe, expect, test } from "vitest";
import { calendarOwnerProof } from "../src/svc/calendar-scheduling.ts";

describe("core-calendar-owner-proof-time", () => {
  test("core-calendar-owner-proof-time", () => {
    const owner = { app: "friends", personId: "p1", memberId: "m1" } as never; expect(() => calendarOwnerProof(owner, "abc", Number.NaN)).toThrow(RangeError); expect(() => calendarOwnerProof(owner, "abc", -1)).toThrow(RangeError);
    const proof = calendarOwnerProof(owner, "abc", 1000000000000); expect(proof.issuedAt).toBe(1000000000000); expect(proof.expiresAt).toBeGreaterThan(proof.issuedAt);
  });
});
