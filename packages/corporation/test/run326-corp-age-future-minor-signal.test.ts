import { describe, expect, test } from "vitest";
import { AgeAuthority } from "../src/age-authority.ts";

describe("corp-age-future-minor-signal", () => {
  test("corp-age-future-minor-signal", () => {
    const authority = new AgeAuthority({ clock: { now: () => 1000 } } as never); authority.flagMinorSignal("person-1", 999999); expect(authority.getRecord("person-1")?.minorSignalAt).toBe(1000);
    const authority2 = new AgeAuthority({ clock: { now: () => 1000 } } as never); authority2.flagMinorSignal("person-1", 500); expect(authority2.getRecord("person-1")?.minorSignalAt).toBe(500);
  });
});
