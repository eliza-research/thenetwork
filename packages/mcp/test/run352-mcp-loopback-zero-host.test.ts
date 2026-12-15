import { describe, expect, test } from "vitest";
import { isLoopbackHost } from "../src/util.ts";

describe("mcp-loopback-zero-host", () => {
  test("mcp-loopback-zero-host", () => {
    expect(isLoopbackHost("0.0.0.0")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("8.8.8.8")).toBe(false);
    expect(isLoopbackHost("[::]")).toBe(true);
    expect(isLoopbackHost("::")).toBe(true);
    expect(isLoopbackHost("example.com")).toBe(false);
  });
});
