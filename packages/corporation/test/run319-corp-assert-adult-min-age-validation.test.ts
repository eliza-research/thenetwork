import { describe, expect, test } from "vitest";
import { AgeAuthority } from "../src/age-authority.ts";

describe("corp-assert-adult-min-age-validation", () => {
  test("corp-assert-adult-min-age-validation", () => {
    const auth = new AgeAuthority({ clock: { now: () => 1_700_000_000_000 } as never });
    expect(auth.assertAdult({ personId: "p1", statedAge: 30 }, "test", Number.NaN).ok).toBe(false);
    expect(auth.assertAdult({ personId: "p2", statedAge: 30 }, "test", 16).ok).toBe(false);
    expect(auth.assertAdult({ personId: "p3", statedAge: 30 }, "test", 21).ok).toBe(true);
  });
});
