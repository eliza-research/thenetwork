import { describe, expect, test } from "vitest";
import { normalizeAddress, toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-germany", () => {
  test("bloo-phone-trunk-zero-germany", () => {
    expect(toE164("+49 (0) 30 901820")).toBe("+4930901820");
    expect(normalizeAddress("+61 (0) 2 9374 4000")).toBe("+61293744000");
    expect(toE164("+442079460958")).toBe("+442079460958");
  });
});
