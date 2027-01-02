import { describe, expect, test } from "vitest";
import { toE164 } from "../src/phone.ts";

describe("NANP validity in toE164", () => {
  test("impossible area codes and exchanges are not phone numbers", () => {
    expect(toE164("(012) 555-0101")).toBeNull();
    expect(toE164("+1 911 555 0101")).toBeNull();
    expect(toE164("212-155-0101")).toBeNull();
    expect(toE164("212-911-0101")).toBeNull();
  });
  test("valid NANP and international numbers are unchanged", () => {
    expect(toE164("+1 (212) 555-0101")).toBe("+12125550101");
    expect(toE164("+44 20 7946 0958")).toBe("+442079460958");
  });
});
