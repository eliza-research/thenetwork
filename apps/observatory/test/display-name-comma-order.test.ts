import { describe, expect, test } from "vitest";
import { displayName } from "../src/scrub.ts";

describe("displayName comma order", () => {
  test("surname, first name displays scrubbed by first name", () => {
    expect(displayName("Chen, Maya", false)).toBe("Maya C.");
    expect(displayName("Maya Chen", false)).toBe("Maya C.");
    expect(displayName("Maya", false)).toBe("Maya");
    expect(displayName("", false)).toBe("Unnamed member");
  });
});
