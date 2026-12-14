import { describe, expect, test } from "vitest";
import { AgeAuthority } from "../src/age-authority.ts";

describe("corp-age-restore-nan-updated", () => {
  test("corp-age-restore-nan-updated", () => {
    const authority = new AgeAuthority({ clock: { now: () => 5000 } } as never); authority.restore([{ personId: "m1", priorReadings: [30], minorSignalAt: null, ageConflict: false, barred: false, updatedAtMs: Number.NaN }] as never); expect(authority.snapshot()[0]?.updatedAtMs).toBe(5000);
    const authority2 = new AgeAuthority({ clock: { now: () => 5000 } } as never); authority2.restore([{ personId: "m1", priorReadings: [30], minorSignalAt: null, ageConflict: false, barred: false, updatedAtMs: 1234 }] as never); expect(authority2.snapshot()[0]?.updatedAtMs).toBe(1234);
  });
});
