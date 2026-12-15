import { describe, expect, test } from "vitest";
import { tokenHash } from "../src/sessions.ts";

describe("plat-session-token-padded", () => {
  test("plat-session-token-padded", () => {
    expect(tokenHash(" abc ", "s")).toBe(tokenHash("abc", "s"));
    expect(tokenHash("abc", "s")).not.toBe(tokenHash("abd", "s"));
  });
  test("run350 follow-up", () => {
    expect(tokenHash("   ", "s")).not.toBe(tokenHash("", "s"));
    expect(tokenHash("\tabc\n", "s")).toBe(tokenHash("abc", "s"));
  });
});

