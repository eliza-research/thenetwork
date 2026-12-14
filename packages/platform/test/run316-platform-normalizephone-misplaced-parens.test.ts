import { describe, expect, test } from "vitest";
import { normalizePhone } from "../src/phone.ts";

describe("platform-normalizephone-misplaced-parens", () => {
  test("platform-normalizephone-misplaced-parens", () => {
    expect(normalizePhone("212)555(0101")).toBeUndefined();
    expect(normalizePhone("(212) 555-0101")).toBe("+12125550101");
  });
});
