import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { MemoryAgeAssuranceAdapter } from "../src/age-assurance.ts";

describe("MemoryAgeAssuranceAdapter claimed inputs", () => {
  const mem = () => new MemoryAgeAssuranceAdapter({ clock: new SimClock(Date.UTC(2026, 10, 1)), secret: "unit-test-secret-key-32-chars-ok" });

  test("a claimed band outside the verified set is refused, not signed", async () => {
    await expect(mem().requestAttestation({
      subjectId: "mem_1", method: "carrier_telco_age", claimedAgeBand: "adult-ish" as never,
    })).rejects.toThrow(/claimed age band/);
  });

  test("a blank subject and an unknown method are refused", async () => {
    await expect(mem().requestAttestation({
      subjectId: "  ", method: "carrier_telco_age", claimedAgeBand: "adult_18_plus",
    })).rejects.toThrow(/subjectId/);
    await expect(mem().requestAttestation({
      subjectId: "mem_1", method: "guess" as never, claimedAgeBand: "adult_18_plus",
    })).rejects.toThrow(/method/);
  });

  test("a valid claimed band still attests", async () => {
    const tok = await mem().requestAttestation({
      subjectId: "mem_1", method: "carrier_telco_age", claimedAgeBand: "adult_18_plus",
    });
    expect(tok.ageBand).toBe("adult_18_plus");
  });
});
