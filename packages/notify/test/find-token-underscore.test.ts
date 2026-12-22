import { describe, expect, test } from "vitest";
import { findToken } from "../src/tokens.ts";

describe("findToken underscore-wrapped tokens", () => {
  test("reads a token wrapped in markdown underscores", () => {
    expect(findToken("update _T-7F3K9Q_ please")).toBe("T-7F3K9Q");
    expect(findToken("update_T-7F3K9Q_please")).toBe("T-7F3K9Q");
  });

  test("still reads a plain token and rejects glued alphanumerics", () => {
    expect(findToken("update T-7F3K9Q please")).toBe("T-7F3K9Q");
    expect(findToken("(t-7f3k9q).")).toBe("T-7F3K9Q");
    expect(findToken("XT-7F3K9Q")).toBeUndefined();
    expect(findToken("T-7F3K9Q7")).toBeUndefined();
    expect(findToken("no token here")).toBeUndefined();
  });
});
