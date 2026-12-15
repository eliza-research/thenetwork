import { describe, expect, test } from "vitest";
import { randomToken } from "../src/util.ts";

describe("mcp-random-token-prefix", () => {
  test("mcp-random-token-prefix", () => {
    expect(randomToken("tok ")).not.toContain(" ");
    expect(randomToken("tok\n")).not.toContain("\n");
    expect(randomToken("tok_")).toMatch(/^tok_[A-Za-z0-9_-]+$/);
  });
});
