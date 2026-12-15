import { describe, expect, test } from "vitest";
import { AgeAuthority } from "../src/age-authority.ts";

describe("corp-age-min-age-nan", () => {
  test("corp-age-min-age-nan", () => {
    const auth = new AgeAuthority();
    expect(auth.assertAdult({ statedAge: 30 } as never, "test", Number.NaN).ok).toBe(false);
    expect(auth.assertAdult({ statedAge: 30 } as never, "test", 21.5).ok).toBe(false);
    expect(auth.assertAdult({ statedAge: 30 } as never, "test", 21).ok).toBe(true);
  });
});
