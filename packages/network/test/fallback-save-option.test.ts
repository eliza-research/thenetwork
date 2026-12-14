import { describe, expect, test } from "vitest";
import { parseFallbackSmsCommand } from "../service/fallback.ts";

describe("parseFallbackSmsCommand option number", () => {
  test("an option or number word before the digit reads like the bare digit", () => {
    expect(parseFallbackSmsCommand("save 1")).toEqual({ kind: "save", index: 1 });
    expect(parseFallbackSmsCommand("save option 1")).toEqual({ kind: "save", index: 1 });
    expect(parseFallbackSmsCommand("save number 2 please")).toEqual({ kind: "save", index: 2 });
    expect(parseFallbackSmsCommand("report option 3")).toEqual({ kind: "report", index: 3 });
  });

  test("an option with no in-range digit is still not a command", () => {
    expect(parseFallbackSmsCommand("save option")).toBeUndefined();
    expect(parseFallbackSmsCommand("save option 0")).toBeUndefined();
    expect(parseFallbackSmsCommand("save option 21")).toBeUndefined();
    expect(parseFallbackSmsCommand("don't save option 1")).toBeUndefined();
  });
});
