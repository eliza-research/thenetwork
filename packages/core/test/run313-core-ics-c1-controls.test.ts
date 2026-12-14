import { describe, expect, test } from "vitest";
import { escapeIcsText } from "../src/ics.ts";

describe("core-ics-c1-controls", () => {
  test("core-ics-c1-controls", () => {
    expect(escapeIcsText("a\u0081b\u009fc")).toBe("a b c");
    expect(escapeIcsText("a\u0085b")).toBe("a\\nb");
  });
});
