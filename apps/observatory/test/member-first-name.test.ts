import { describe, expect, test } from "vitest";
import { firstNameOf } from "../web/member-first-name.ts";

describe("firstNameOf", () => {
  test("a padded name still gives its first name", () => {
    expect(firstNameOf("  Maya Rao", "m1")).toBe("Maya");
    expect(firstNameOf("\tMaya\tRao", "m1")).toBe("Maya");
    expect(firstNameOf("Maya Rao", "m1")).toBe("Maya");
  });

  test("a blank or missing name falls back instead of leaving an empty slot", () => {
    expect(firstNameOf("   ", "m1")).toBe("m1");
    expect(firstNameOf("", "m1")).toBe("m1");
    expect(firstNameOf(undefined, "m1")).toBe("m1");
  });
});
