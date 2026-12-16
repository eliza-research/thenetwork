import { describe, expect, test } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("core-pii-labelled-tax-id-sort-code", () => {
  test("core-pii-labelled-tax-id-sort-code", () => {
    expect(maskPii("tax id 12-3456789")).not.toContain("12-3456789"); expect(maskPii("tax id 12-3456789")).not.toContain("12-"); expect(maskPii("sort code 12-34-56")).not.toContain("12-34-56"); expect(maskPii("ein: 12-3456789")).not.toContain("3456789");
    expect(maskPii("meet at 7 on 2026-01-01")).toContain("2026-01-01"); expect(maskPii("zip 10001")).toContain("10001");
  });
});
