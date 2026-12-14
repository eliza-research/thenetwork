import { describe, expect, test } from "vitest";
import { fromMemberDomain, toMemberDomain, toMemberDomainBrand } from "../src/apps.ts";

describe("platform-member-domain-unknown", () => {
  test("platform-member-domain-unknown", () => {
    expect(() => toMemberDomain("constructor" as never)).toThrow();
    expect(() => toMemberDomainBrand("nope" as never)).toThrow();
    expect(fromMemberDomain("Dating")).toBe("dating"); expect(toMemberDomain("business")).toBe("Business");
  });
});
