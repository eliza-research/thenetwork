import { describe, expect, test } from "vitest";
import { displayName } from "../src/scrub.ts";

describe("displayName last initial", () => {
  test("astral and punctuated last names initial correctly", () => {
    expect(displayName("Maya \u{10428}abc", false)).toBe("Maya \u{10400}.");
    expect(displayName("Maya (Smith", false)).toBe("Maya S.");
    expect(displayName("Maya 123", false)).toBe("Maya");
    expect(displayName("Maya Rose Chen", false)).toBe("Maya C.");
  });
});
