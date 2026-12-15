import { describe, expect, test } from "vitest";
import { toE164 } from "../src/phone.ts";

describe("bloo-phone-011-prefix", () => {
  test("bloo-phone-011-prefix", () => {
    expect(toE164("01144 20 7946 0958")).toBe("+442079460958");
    expect(toE164("011 33 1 42 68 53 00")).toBe("+33142685300");
    expect(toE164("+442079460958")).toBe("+442079460958");
  });
});
