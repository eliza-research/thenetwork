import { describe, expect, test } from "vitest";
import { toE164 } from "../src/phone.ts";

describe("blooio-phone-bare-short", () => {
  test("blooio-phone-bare-short", () => {
    expect(toE164("21255501")).toBeNull();
    expect(toE164("442079460958")).toBeNull();
    expect(toE164("212-555-0101")).toBe("+12125550101");
    expect(toE164("+44 20 7946 0958")).toBe("+442079460958");
  });
});
