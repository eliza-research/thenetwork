import { describe, expect, it } from "vitest";
import { escapeIcsText } from "../src/ics.ts";

describe("escapeIcsText line separators", () => {
  it("escapes Unicode line/paragraph separators and NEL like a newline", () => {
    expect(escapeIcsText("a\u2028b")).toBe("a\\nb");
    expect(escapeIcsText("a\u2029b")).toBe("a\\nb");
    expect(escapeIcsText("a\u0085b")).toBe("a\\nb");
  });
  it("existing escapes are unchanged", () => {
    expect(escapeIcsText("a\nb;c,d")).toBe("a\\nb\\;c\\,d");
    expect(escapeIcsText("plain text")).toBe("plain text");
  });
});
