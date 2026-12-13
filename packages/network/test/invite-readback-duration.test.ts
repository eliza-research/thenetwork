import { describe, expect, test } from "vitest";
import { copy } from "../src/copy.ts";

describe("inviteVouchReadback duration", () => {
  test("sane durations print as before", () => {
    expect(copy.inviteVouchReadback("Maya", "friend", 24, "well")).toContain("24 months");
    expect(copy.inviteVouchReadback("Maya", "friend", 1, "well")).toContain("1 month,");
    expect(copy.inviteVouchReadback("Maya", "friend", 0, "well")).toContain("less than a month");
  });
  test("a bad duration falls back instead of printing NaN or a fraction", () => {
    expect(copy.inviteVouchReadback("Maya", "friend", Number.NaN, "well")).toContain("less than a month");
    expect(copy.inviteVouchReadback("Maya", "friend", 18.5, "well")).toContain("less than a month");
    expect(copy.inviteVouchReadback("Maya", "friend", -2, "well")).toContain("less than a month");
  });
});
