import { describe, expect, test } from "vitest";
import { escapeIcsText } from "../src/ics.ts";

describe("escapeIcsText invalid characters", () => {
  test("lone surrogates and C1 controls become spaces", () => {
    expect(escapeIcsText("meet \uD83D soon")).toBe("meet   soon");
    expect(escapeIcsText("meet \uDE00 soon")).toBe("meet   soon");
    expect(escapeIcsText("a\u0081b\u009fc")).toBe("a b c");
  });

  test("paired surrogates and ordinary escapes are unchanged", () => {
    expect(escapeIcsText("meet \uD83D\uDE00, soon; bring \\ tea")).toBe("meet \uD83D\uDE00\\, soon\\; bring \\\\ tea");
    expect(escapeIcsText("line one\nline two")).toBe("line one\\nline two");
  });
});
