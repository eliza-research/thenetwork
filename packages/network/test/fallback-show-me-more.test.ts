import { describe, expect, test } from "vitest";
import { parseFallbackSmsCommand } from "../service/fallback.ts";

describe("parseFallbackSmsCommand show me more", () => {
  test("the me and options forms read like show more", () => {
    expect(parseFallbackSmsCommand("show more")).toEqual({ kind: "more" });
    expect(parseFallbackSmsCommand("show me more")).toEqual({ kind: "more" });
    expect(parseFallbackSmsCommand("more options")).toEqual({ kind: "more" });
    expect(parseFallbackSmsCommand("more options please")).toEqual({ kind: "more" });
  });

  test("a different request stays unread", () => {
    expect(parseFallbackSmsCommand("show me the menu")).toBeUndefined();
    expect(parseFallbackSmsCommand("show me more later")).toBeUndefined();
  });
});
