// spec/browserJoin.md, "Confirm my own phone": the page validates the number itself and shows
// the inline InvalidPhone error instead of sending a number the server will refuse.
import { describe, expect, it } from "vitest";
import { toE164 } from "../src/api/join.ts";

describe("join phone validation (spec/browserJoin.md, \"Confirm my own phone\")", () => {
  it("rejects N11 service codes as the area code", () => {
    expect(toE164("911-555-0142")).toBeNull();
    expect(toE164("(211) 555-0142")).toBeNull();
    expect(toE164("1 411 555 0142")).toBeNull();
  });

  it("rejects N11 service codes as the exchange", () => {
    expect(toE164("212-911-0142")).toBeNull();
    expect(toE164("2124110142")).toBeNull();
  });

  it("still accepts ordinary numbers and rejects the shapes it already rejected", () => {
    expect(toE164("(212) 555-0142")).toBe("+12125550142");
    expect(toE164("1 212 555 0142")).toBe("+12125550142");
    expect(toE164("012-555-0142")).toBeNull();
    expect(toE164("212-155-0142")).toBeNull();
    expect(toE164("212-555-014")).toBeNull();
  });
});
