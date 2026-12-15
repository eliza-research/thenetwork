import { describe, expect, test } from "vitest";
import { stripBusinessTag, T } from "../src/packs/business/schema.ts";

describe("eng-business-tag-blank-value", () => {
  test("eng-business-tag-blank-value", () => {
    expect(stripBusinessTag(T.family, "family")).toBeUndefined();
    expect(stripBusinessTag(`${T.family}   `, "family")).toBeUndefined();
    expect(stripBusinessTag(`${T.family} tech `, "family")).toBe("tech");
    expect(stripBusinessTag("peon:other:tech", "family")).toBeUndefined();
    expect(stripBusinessTag(`${T.family}\u200b`, "family")).toBeUndefined(); expect(stripBusinessTag(`${T.family}\u2060`, "family")).toBeUndefined();
  });
});
