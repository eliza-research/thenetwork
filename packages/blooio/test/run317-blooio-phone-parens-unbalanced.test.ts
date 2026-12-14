import { describe, expect, test } from "vitest";
import { toE164 } from "../src/phone.ts";

describe("blooio-phone-parens-unbalanced", () => {
  test("blooio-phone-parens-unbalanced", () => {
    expect(toE164("(212 555-0101")).toBeNull();
    expect(toE164("212) 555-0101")).toBeNull();
    expect(toE164("(212) 555-0101")).toBe("+12125550101");
  });
});
