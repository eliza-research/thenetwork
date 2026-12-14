import { describe, expect, it } from "vitest";
import { parseFallbackSmsCommand } from "../service/fallback.ts";

describe("parseFallbackSmsCommand fullwidth forms", () => {
  it("reads fullwidth and other-script digits like ASCII", () => {
    expect(parseFallbackSmsCommand("save ３")).toEqual({ kind: "save", index: 3 });
    expect(parseFallbackSmsCommand("ＳＡＶＥ ３")).toEqual({ kind: "save", index: 3 });
    expect(parseFallbackSmsCommand("report ２")).toEqual({ kind: "report", index: 2 });
    expect(parseFallbackSmsCommand("save ٣")).toEqual({ kind: "save", index: 3 });
    expect(parseFallbackSmsCommand("save ③")).toEqual({ kind: "save", index: 3 });
    expect(parseFallbackSmsCommand("ＭＯＲＥ")).toEqual({ kind: "more" });
    expect(parseFallbackSmsCommand("ｓｋｉｐ")).toEqual({ kind: "skip" });
  });

  it("keeps the existing bounds", () => {
    expect(parseFallbackSmsCommand("save 3")).toEqual({ kind: "save", index: 3 });
    expect(parseFallbackSmsCommand("save 21")).toBeUndefined();
    expect(parseFallbackSmsCommand("save ２１")).toBeUndefined();
    expect(parseFallbackSmsCommand("save 0")).toBeUndefined();
    expect(parseFallbackSmsCommand("hello there")).toBeUndefined();
  });
});
