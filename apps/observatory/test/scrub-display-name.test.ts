import { describe, expect, test } from "vitest";
import { displayName } from "../src/scrub.ts";

describe("displayName PII scrubbing", () => {
  test("a contact detail stored as the first name token is masked when not revealed", () => {
    expect(displayName("maya@example.com Smith", false)).toBe("[email] S.");
    expect(displayName("2125550102 Smith", false)).toBe("[phone] S.");
    expect(displayName("@mayarose Smith", false)).toBe("[handle] S.");
    expect(displayName("maya@example.com", false)).toBe("[email]");
  });

  test("ordinary names and the reveal path are unchanged", () => {
    expect(displayName("Maya Rose Chen", false)).toBe("Maya C.");
    expect(displayName("Maya", false)).toBe("Maya");
    expect(displayName("maya@example.com Smith", true)).toBe("maya@example.com Smith");
    expect(displayName(null, false)).toBe("Unnamed member");
    // A surname starting outside the BMP keeps its whole first code point as the initial.
    expect(displayName("Maya \u{20000}\u660e", false)).toBe("Maya \u{20000}.");
  });
});
