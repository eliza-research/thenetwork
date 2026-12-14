import { describe, expect, it } from "vitest";
import { toE164 } from "./join.ts";
describe("join toE164 guard", () => {
  it("refuses letters, a misplaced plus and N11 codes", () => {
    expect(toE164("(212) 555-0101")).toBe("+12125550101");
    expect(toE164("2125550101abc")).toBeNull();
    expect(toE164("212+5550101")).toBeNull();
    expect(toE164("9115550101")).toBeNull();
    expect(toE164("2129110101")).toBeNull();
  });
});
