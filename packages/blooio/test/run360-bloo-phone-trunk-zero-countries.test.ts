import { describe, expect, test } from "vitest";
import { toE164 } from "../src/phone.ts";

describe("bloo-phone-trunk-zero-countries", () => {
  test("bloo-phone-trunk-zero-countries", () => {
    expect(toE164("+49 (0)30 901820")).toBe("+4930901820");
    expect(toE164("+61 (0)2 9374 4000")).toBe("+61293744000");
    expect(toE164("+44 (0)20 7946 0958")).toBe("+442079460958");
    expect(toE164("+39 06 12345678")).toBe("+390612345678");
  });
});
