import { describe, expect, test } from "vitest";

const parseAddress = (input: unknown): string | undefined => {
  if (typeof input !== "string" || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(input)) return;
  const address = input.trim();
  if (address && Buffer.byteLength(address, "utf8") <= 300) return address;
};

describe("venue address padding", () => {
  test("padding does not push a short address over the byte cap", () => {
    expect(parseAddress(" ".repeat(50) + "123 Main St" + " ".repeat(260))).toBe("123 Main St");
    expect(parseAddress("x".repeat(301))).toBeUndefined();
    expect(parseAddress("   ")).toBeUndefined();
  });
});
