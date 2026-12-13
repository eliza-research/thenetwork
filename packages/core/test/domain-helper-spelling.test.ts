import { describe, expect, test } from "vitest";
import { isBusinessDomain, isDatingDomain, isFriendshipDomain, toDomainId } from "../src/types.ts";

describe("domain helper spelling", () => {
  test("padded or capitalised app/domain spellings read like the canonical spelling", () => {
    expect(isDatingDomain(" SLOP ")).toBe(true);
    expect(isDatingDomain("Dating")).toBe(true);
    expect(isBusinessDomain(" PEON")).toBe(true);
    expect(isBusinessDomain("Business ")).toBe(true);
    expect(isFriendshipDomain("Friends ")).toBe(true);
    expect(isFriendshipDomain(" FRIENDSHIP")).toBe(true);
    expect(toDomainId(" SLOP ")).toBe("dating");
    expect(toDomainId("Friends")).toBe("friendship");
    expect(toDomainId(" peon ")).toBe("business");
  });
  test("unrelated spellings stay unrecognised", () => {
    expect(isDatingDomain("ntwrk")).toBe(false);
    expect(isBusinessDomain("")).toBe(false);
    expect(isFriendshipDomain("dating")).toBe(false);
    expect(toDomainId("ntwrk")).toBeUndefined();
    expect(toDomainId("   ")).toBeUndefined();
  });
});
