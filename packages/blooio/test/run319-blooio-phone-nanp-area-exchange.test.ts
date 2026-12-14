import { describe, expect, test } from "vitest";
import { toE164 } from "../src/phone.ts";

describe("blooio-phone-nanp-area-exchange", () => {
  test("blooio-phone-nanp-area-exchange", () => {
    expect(toE164("012-345-6789")).toBeNull();
    expect(toE164("+1 212-055-0101")).toBeNull();
    expect(toE164("212-555-0101")).toBe("+12125550101");
    expect(toE164("+44 20 7946 0958")).toBe("+442079460958");
  });
});
