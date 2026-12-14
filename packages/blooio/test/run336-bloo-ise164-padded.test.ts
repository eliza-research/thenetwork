import { describe, expect, test } from "vitest";
import { isE164 } from "../src/phone.ts";

describe("bloo-ise164-padded", () => {
  test("bloo-ise164-padded", () => {
    expect(isE164(" +15551234567 ")).toBe(true); expect(isE164("+15551234567")).toBe(true);
    expect(isE164("5551234567")).toBe(false); expect(isE164(" +0123 ")).toBe(false);
  });
});
