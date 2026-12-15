import { describe, expect, test } from "vitest";
import { SHAREABLE_FIELDS } from "../src/accounts.ts";

describe("plat-shareable-fields-frozen", () => {
  test("plat-shareable-fields-frozen", () => {
    expect(Object.isFrozen(SHAREABLE_FIELDS)).toBe(true);
    expect(SHAREABLE_FIELDS).toContain("city");
    expect(SHAREABLE_FIELDS).not.toContain("phone" as never);
  });
});
