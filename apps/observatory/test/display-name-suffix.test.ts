import { describe, expect, test } from "vitest";
import { displayName } from "../src/scrub.ts";

describe("displayName generational suffixes", () => {
  test("the surname initial is shown, not the suffix initial", () => {
    expect(displayName("Maya Chen Jr.", false)).toBe("Maya C.");
    expect(displayName("Maya Chen Sr", false)).toBe("Maya C.");
    expect(displayName("Maya Chen III", false)).toBe("Maya C.");
    expect(displayName("Maya Chen IV", false)).toBe("Maya C.");
  });

  test("ordinary names keep their current display", () => {
    expect(displayName("Maya Chen", false)).toBe("Maya C.");
    expect(displayName("Maya van der Berg", false)).toBe("Maya B.");
    expect(displayName("Maya", false)).toBe("Maya");
    expect(displayName("Maya Chen Jr.", true)).toBe("Maya Chen Jr.");
  });
});
