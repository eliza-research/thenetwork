import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-normalize-display-email", () => {
  test("bloo-normalize-display-email", () => {
    expect(normalizeAddress("Ana <Ana@Example.com>")).toBe("ana@example.com");
    expect(normalizeAddress("ana@example.com")).toBe("ana@example.com");
  });
});
