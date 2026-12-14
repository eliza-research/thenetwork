import { describe, expect, test } from "vitest";
import { toMemberDomain, toMemberDomainBrand } from "../src/apps.ts";

describe("platform-memberdomain-prototype", () => {
  test("platform-memberdomain-prototype", () => {
    expect(toMemberDomain("toString" as never)).toBeUndefined();
    expect(toMemberDomainBrand("constructor" as never)).toBeUndefined();
    expect(toMemberDomain("dating")).toBe("Dating");
  });
});
