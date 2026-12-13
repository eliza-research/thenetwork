import { describe, expect, it } from "vitest";
import { clampSms } from "../src/smsCopy.ts";

describe("clampSms blank text", () => {
  it("a blank main text uses the fallback instead of returning empty copy", () => {
    expect(clampSms("   ", "Fallback copy here.")).toBe("Fallback copy here.");
    expect(clampSms("", "Fallback copy here.")).toBe("Fallback copy here.");
  });
  it("controls: normal and fallback-free calls are unchanged", () => {
    expect(clampSms("Hello   world")).toBe("Hello world");
    expect(clampSms("   ")).toBe("");
    expect(clampSms("Short.", "Fallback copy here.")).toBe("Short.");
  });
});
