import { describe, expect, test } from "vitest";
import { displayName } from "../src/scrub.ts";

describe("displayName astral-plane surname initial", () => {
  test("the initial is a whole code point, not a lone surrogate", () => {
    expect(displayName("Maya 𐍈abc", false)).toBe("Maya 𐍈.");
  });

  test("ordinary surnames are unchanged", () => {
    expect(displayName("Maya Chen", false)).toBe("Maya C.");
    expect(displayName("Maya", false)).toBe("Maya");
  });
});
