import { describe, expect, test } from "vitest";
import { normalizePhone } from "../src/phone.ts";

describe("normalizePhone extension", () => {
  test("trailing extension is dropped", () => {
    expect(normalizePhone("212-555-0101 x89")).toBe("+12125550101");
    expect(normalizePhone("(212) 555-0101 ext. 123")).toBe("+12125550101");
    expect(normalizePhone("212-555-0101")).toBe("+12125550101");
    expect(normalizePhone("x89")).toBeUndefined();
  });
});
