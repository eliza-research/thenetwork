import { describe, expect, test } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("core-pii-underscore-grouped-digits", () => {
  test("core-pii-underscore-grouped-digits", () => {
    const out = maskPii("card 4111_1111_1111_1111 please"); expect(out).toContain("[number]"); expect(out).not.toContain("4111");
    expect(maskPii("zip 94103")).toContain("94103");
  });
});
