import { describe, expect, test } from "vitest";
import { whenPhrase } from "../src/copy.ts";

describe("net-when-phrase-invalid-time", () => {
  test("net-when-phrase-invalid-time", () => {
    expect(whenPhrase(Number.NaN)).toBe("soon"); expect(whenPhrase(Number.POSITIVE_INFINITY)).toBe("soon");
    expect(whenPhrase(Date.UTC(2026, 9, 8, 23, 0))).toContain("Thursday");
  });
});
