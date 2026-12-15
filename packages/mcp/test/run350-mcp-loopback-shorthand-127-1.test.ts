import { describe, expect, test } from "vitest";
import { isLoopbackHost } from "../src/util.ts";

describe("mcp-loopback-shorthand-127-1", () => {
  test("mcp-loopback-shorthand-127-1", () => {
    expect(isLoopbackHost("127.1")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("128.1")).toBe(false);
  });
});
