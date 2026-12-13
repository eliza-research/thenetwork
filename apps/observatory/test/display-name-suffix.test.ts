import { describe, expect, test } from "vitest";
import { displayName } from "../src/scrub.ts";

describe("displayName suffix", () => {
  test("a generational suffix is not the surname", () => {
    expect(displayName("Maya Chen Jr", false)).toBe("Maya C.");
    expect(displayName("Maya Chen Jr.", false)).toBe("Maya C.");
    expect(displayName("Maya Chen", false)).toBe("Maya C.");
  });
});
