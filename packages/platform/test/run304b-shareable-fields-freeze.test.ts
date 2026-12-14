import { describe, expect, test } from "vitest";
import { SHAREABLE_FIELDS } from "../src/accounts.ts";

describe("shareable fields freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SHAREABLE_FIELDS)).toBe(true);
    expect(() => (SHAREABLE_FIELDS as unknown as string[]).push("phone")).toThrow();
    expect(SHAREABLE_FIELDS).toEqual(["first_name", "city", "age_band", "interests"]);
  });
});
