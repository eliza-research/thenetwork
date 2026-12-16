import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-germany-australia", () => {
  test("bloo-phone-trunk-zero-germany-australia", () => {
    expect(toE164("+49 (0) 30 901820")).toBe("+4930901820");
    expect(toE164("+61 (0) 2 9374 4000")).toBe("+61293744000");
    expect(normalizeAddress("+49 (0) 30 901820")).toBe("+4930901820");
  });
});
