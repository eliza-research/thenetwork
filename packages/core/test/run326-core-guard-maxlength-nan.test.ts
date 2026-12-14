import { describe, expect, test } from "vitest";
import { LeakGuard } from "../src/guard.ts";

describe("core-guard-maxlength-nan", () => {
  test("core-guard-maxlength-nan", () => {
    expect(new LeakGuard({ maxLength: Number.NaN, contacts: false }).check("x".repeat(20_001))).toEqual(["too_long"]);
    expect(new LeakGuard({ maxLength: 5, contacts: false }).check("123456")).toEqual(["too_long"]);
    expect(new LeakGuard({ maxLength: 5, contacts: false }).check("12345")).toEqual([]);
  });
});
