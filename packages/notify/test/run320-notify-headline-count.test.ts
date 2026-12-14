import { describe, expect, test } from "vitest";
import { headline } from "../src/compose.ts";

describe("notify-headline-count", () => {
  test("notify-headline-count", async () => {
    expect(() => headline(0)).toThrow(RangeError);
    expect(() => headline(1.5)).toThrow(RangeError);
    expect(() => headline(Number.NaN)).toThrow(RangeError);
    expect(headline(1)).toContain("a new update");
    expect(headline(3)).toContain("3 new updates");
  });
});
