import { describe, expect, test } from "vitest";
import { calendarOwnerProof } from "../src/svc/calendar-scheduling.ts";

describe("core-calendar-owner-proof-inputs", () => {
  test("core-calendar-owner-proof-inputs", () => {
    { const owner = { app: "ntwrk", personId: "p1", memberId: "m1" } as never; expect(() => calendarOwnerProof(owner, "abc", 1000)).toThrow(/digest/); expect(() => calendarOwnerProof(owner, "a".repeat(64), Number.NaN)).toThrow(/real time/); }
    { const owner = { app: "ntwrk", personId: "p1", memberId: "m1" } as never; const proof = calendarOwnerProof(owner, "a".repeat(64), 1000); expect(proof.issuedAt).toBe(1000); expect(proof.expiresAt).toBeGreaterThan(1000); }
  });
});
