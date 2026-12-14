import { describe, expect, test } from "vitest";
import { displayName } from "../src/scrub.ts";

describe("displayName surname initial grapheme", () => {
  test("astral and combining-mark initials stay whole", () => {
    expect(displayName("Maya \u{10428}mith", false)).toBe("Maya \u{10400}.");
    expect(displayName("Maya e\u0301clair", false)).toBe("Maya E\u0301.");
  });
  test("ordinary names are unchanged", () => {
    expect(displayName("Maya Rose Chen", false)).toBe("Maya C.");
    expect(displayName("Maya", false)).toBe("Maya");
    expect(displayName(null, false)).toBe("Unnamed member");
  });
});
