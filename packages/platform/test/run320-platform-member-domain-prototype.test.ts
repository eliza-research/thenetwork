import { describe, expect, test } from "vitest";
import { toMemberDomain, fromMemberDomain, toMemberDomainBrand } from "../src/apps.ts";

describe("platform-member-domain-prototype", () => {
  test("platform-member-domain-prototype", () => {
    expect(toMemberDomain("constructor" as never)).toBeUndefined();
    expect(fromMemberDomain("toString" as never)).toBeUndefined();
    expect(toMemberDomainBrand("constructor" as never)).toBeUndefined();
    expect(toMemberDomain("dating")).toBe("Dating");
  });
});
