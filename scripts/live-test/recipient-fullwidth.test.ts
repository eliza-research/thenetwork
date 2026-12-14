import { describe, expect, test } from "vitest";
import { normalizeRecipient } from "./safety.ts";

describe("normalizeRecipient fullwidth spellings", () => {
  test("fullwidth phone, email and handle spellings normalize", () => {
    expect(normalizeRecipient("phone", "\uFF0B\uFF11\uFF14\uFF11\uFF15\uFF15\uFF15\uFF15\uFF10\uFF11\uFF13\uFF12")).toBe("+14155550132");
    expect(normalizeRecipient("email", " Ana@Example.COM. ")).toBe("ana@example.com");
    expect(normalizeRecipient("email", "\uFF41\uFF4E\uFF41\uFF20example.com")).toBe("ana@example.com");
    expect(normalizeRecipient("handle", "\uFF20Ana")).toBe("ana");
  });

  test("plain spellings keep their reading", () => {
    expect(normalizeRecipient("phone", "+1 (415) 555-0132")).toBe("+14155550132");
    expect(normalizeRecipient("email", "ana@example.com")).toBe("ana@example.com");
    expect(normalizeRecipient("handle", "@Ana")).toBe("ana");
  });
});
