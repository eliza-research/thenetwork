import { describe, expect, test } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("core-pii-labelled-dob", () => {
  test("core-pii-labelled-dob", () => {
    { expect(maskPii("date of birth 1990-01-01")).not.toContain("1990"); expect(maskPii("born 01/02/1990")).not.toContain("1990"); expect(maskPii("dob: 1990/01/01")).not.toContain("1990"); }
    { expect(maskPii("meet at 7 on 2026-01-01")).toContain("2026-01-01"); expect(maskPii("zip 10001")).toContain("10001"); }
  });
});
