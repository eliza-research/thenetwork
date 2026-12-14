import { describe, expect, test } from "vitest";
import { assertEnterpriseSenderIsolation, NTWRK_WORK_SENDER_BRAND } from "../src/hiring/engine.ts";

describe("enterprise sender isolation spellings", () => {
  test("a spaced or hyphenated dating domain is still refused", () => {
    for (const sender of ["https://slop . date", "slop-date.example", "brand-slop", "brand slop", "SLOP.DATE"]) {
      expect(assertEnterpriseSenderIsolation(NTWRK_WORK_SENDER_BRAND, sender).ok).toBe(false);
    }
    expect(assertEnterpriseSenderIsolation(NTWRK_WORK_SENDER_BRAND, "ntwrk.work").ok).toBe(true);
    expect(assertEnterpriseSenderIsolation(NTWRK_WORK_SENDER_BRAND, "peon.biz").ok).toBe(true);
  });
});
