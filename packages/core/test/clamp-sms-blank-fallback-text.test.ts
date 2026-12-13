import { describe, expect, it } from "vitest";
import { clampSms } from "../src/smsCopy.ts";

describe("clampSms blank fallback", () => {
  it("falls back to truncating the main text when the fallback is blank", () => {
    const out = clampSms("word ".repeat(100), "   ");
    expect(out.length).toBeGreaterThan(0);
    expect(out.length).toBeLessThanOrEqual(360);
    expect(out.endsWith("...")).toBe(true);
  });
  it("controls: a real fallback still wins", () => {
    expect(clampSms("word ".repeat(100), "Short version")).toBe("Short version");
    expect(clampSms("Short main", "   ")).toBe("Short main");
  });
});
