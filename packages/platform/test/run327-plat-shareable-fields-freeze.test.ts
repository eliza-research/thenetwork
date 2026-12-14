import { describe, expect, test } from "vitest";
import { SHAREABLE_FIELDS } from "../src/accounts.ts";

describe("plat-shareable-fields-freeze", () => {
  test("plat-shareable-fields-freeze", () => {
    expect(() => (SHAREABLE_FIELDS as unknown as string[]).push("phone")).toThrow(); expect(SHAREABLE_FIELDS).not.toContain("phone" as never);
    expect(SHAREABLE_FIELDS).toContain("first_name"); expect(Object.isFrozen(SHAREABLE_FIELDS)).toBe(true);
  });
});
