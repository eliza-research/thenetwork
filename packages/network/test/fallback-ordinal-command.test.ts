import { describe, expect, test } from "vitest";
import { parseFallbackSmsCommand } from "../service/fallback.ts";

describe("parseFallbackSmsCommand ordinal replies", () => {
  test("an ordinal word reads like the digit it names", () => {
    expect(parseFallbackSmsCommand("save 1")).toEqual({ kind: "save", index: 1 });
    expect(parseFallbackSmsCommand("save the first one")).toEqual({ kind: "save", index: 1 });
    expect(parseFallbackSmsCommand("interested in the second one")).toEqual({ kind: "save", index: 2 });
    expect(parseFallbackSmsCommand("report the third")).toEqual({ kind: "report", index: 3 });
    expect(parseFallbackSmsCommand("save the first one please")).toEqual({ kind: "save", index: 1 });
  });

  test("a refusal, a question, or a later tail is not the command", () => {
    expect(parseFallbackSmsCommand("don't save the first one")).toBeUndefined();
    expect(parseFallbackSmsCommand("would you like the first one?")).toBeUndefined();
    expect(parseFallbackSmsCommand("save the first one later")).toBeUndefined();
    expect(parseFallbackSmsCommand("save the twenty-first one")).toBeUndefined();
  });
});
