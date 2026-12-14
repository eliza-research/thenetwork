import { describe, expect, test } from "vitest";
import { romanceCompatible } from "../src/packs/network/rules.ts";

describe("eng-romance-compatible-nan-age", () => {
  test("eng-romance-compatible-nan-age", () => {
    const seeker = { romance: { ageMin: 18, ageMax: 40, seeks: [] } } as never;
    expect(romanceCompatible(seeker, { m: { age: NaN }, romance: { is: [] } } as never)).toBe(false);
    expect(romanceCompatible(seeker, { m: { age: 30 }, romance: { is: [] } } as never)).toBe(true); expect(romanceCompatible(seeker, { m: { age: 17 }, romance: { is: [] } } as never)).toBe(false);
  });
});
