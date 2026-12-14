import { describe, expect, it } from "vitest";
import { displayName } from "../src/scrub.ts";

describe("displayName surname initial", () => {
  it("takes the first letter of the last name, not punctuation or a digit", () => {
    expect(displayName("Maya (Chen)", false)).toBe("Maya C.");
    expect(displayName("Maya 123", false)).toBe("Maya");
    expect(displayName("Maya Chen", false)).toBe("Maya C.");
  });
});
