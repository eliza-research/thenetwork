import { describe, expect, test } from "vitest";
import { publicStatus } from "../src/hooks.ts";

describe("mcp-hooks-review-whitespace", () => {
  test("mcp-hooks-review-whitespace", () => {
    expect(publicStatus(undefined, "   ")).toBe(publicStatus(undefined, null));
    expect(publicStatus(undefined, "approved")).not.toBe(publicStatus(undefined, null));
  });
});
