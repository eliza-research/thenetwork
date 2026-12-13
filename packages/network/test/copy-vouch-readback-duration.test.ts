import { describe, expect, test } from "vitest";
import { copy } from "../src/copy.ts";

describe("inviteVouchReadback duration", () => {
  test("non-finite/negative/fractional months are normalised", () => {
    expect(copy.inviteVouchReadback("Maya", "friend", Number.NaN, "well")).toContain("friend, less than a month, know well");
    expect(copy.inviteVouchReadback("Maya", "friend", -3, "well")).toContain("less than a month");
    expect(copy.inviteVouchReadback("Maya", "friend", 1.9, "well")).toContain("friend, 1 month, know well");
    expect(copy.inviteVouchReadback("Maya", "friend", 24, "well")).toContain("friend, 24 months, know well");
  });
});
