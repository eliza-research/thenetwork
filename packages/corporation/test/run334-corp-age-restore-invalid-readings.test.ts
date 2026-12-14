import { describe, expect, test } from "vitest";
import { AgeAuthority } from "../src/age-authority.ts";

describe("corp-age-restore-invalid-readings", () => {
  test("corp-age-restore-invalid-readings", () => {
    const authority = new AgeAuthority({ clock: { now: () => Date.UTC(2026, 0, 1) } } as never);
    authority.restore([{ personId: "p1", priorReadings: [30, 17.9, -5, 999], minorSignalAt: null, ageConflict: false, barred: false, updatedAtMs: 0 }]);
    expect(authority.getRecord("p1")?.priorReadings).toEqual([30]);
  });
});
