import { describe, expect, test } from "vitest";
import { normalizeRecipient } from "./safety.ts";

describe("normalizeRecipient international prefixes", () => {
  test("00 and 011 exit prefixes canonicalize to the plus form", () => {
    expect(normalizeRecipient("phone", "0044 20 7946 0958")).toBe("+442079460958");
    expect(normalizeRecipient("phone", "01144 20 7946 0958")).toBe("+442079460958");
    expect(normalizeRecipient("phone", "+0044 20 7946 0958")).toBe("+442079460958");
    expect(normalizeRecipient("phone", "\uFF10\uFF10\uFF14\uFF14\uFF12\uFF10\uFF17\uFF19\uFF14\uFF16\uFF10\uFF19\uFF15\uFF18")).toBe("+442079460958");
  });
  test("plus, domestic and other kinds are unchanged", () => {
    expect(normalizeRecipient("phone", "+44 20 7946 0958")).toBe("+442079460958");
    expect(normalizeRecipient("phone", "808-555-0101")).toBe("+18085550101");
    expect(normalizeRecipient("phone", "1-808-555-0101")).toBe("+18085550101");
    expect(normalizeRecipient("email", "QA-Test@Example.org")).toBe("qa-test@example.org");
    expect(normalizeRecipient("handle", "@Internal_Tester")).toBe("internal_tester");
  });
});
