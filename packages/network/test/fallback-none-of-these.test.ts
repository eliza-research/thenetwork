import { describe, expect, test } from "vitest";
import { parseFallbackSmsCommand } from "../service/fallback.ts";

describe("parseFallbackSmsCommand none of these", () => {
  test("the rejection forms read like not interested", () => {
    expect(parseFallbackSmsCommand("not interested")).toEqual({ kind: "skip" });
    expect(parseFallbackSmsCommand("not for me")).toEqual({ kind: "skip" });
    expect(parseFallbackSmsCommand("none of these")).toEqual({ kind: "skip" });
    expect(parseFallbackSmsCommand("none of those, thanks")).toEqual({ kind: "skip" });
  });

  test("a bare courtesy or a deferral stays unread", () => {
    expect(parseFallbackSmsCommand("no thanks")).toBeUndefined();
    expect(parseFallbackSmsCommand("not now")).toBeUndefined();
  });
});
