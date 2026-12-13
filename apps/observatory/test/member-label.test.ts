import { describe, expect, test } from "vitest";
import { areaLabel, memberDisplayName, memberFirstName } from "../web/member-label.ts";

describe("member labels", () => {
  test("a padded name still gives its first name", () => {
    expect(memberFirstName("  Maya Rao", "m1")).toBe("Maya");
    expect(memberFirstName("\tMaya\tRao", "m1")).toBe("Maya");
    expect(memberFirstName("Maya Rao", "m1")).toBe("Maya");
  });

  test("a blank name falls back instead of leaving an empty slot", () => {
    expect(memberFirstName("   ", "m1")).toBe("m1");
    expect(memberFirstName(undefined, "m1")).toBe("m1");
    expect(memberDisplayName("   ", "m1")).toBe("m1");
    expect(memberDisplayName(undefined, "m1")).toBe("m1");
  });

  test("a padded full name is trimmed for display", () => {
    expect(memberDisplayName("  Maya Rao ", "m1")).toBe("Maya Rao");
  });

  test("a blank area has no label and a padded area is trimmed", () => {
    expect(areaLabel("   ")).toBeUndefined();
    expect(areaLabel(undefined)).toBeUndefined();
    expect(areaLabel(" Mission ")).toBe("Mission");
  });
});
