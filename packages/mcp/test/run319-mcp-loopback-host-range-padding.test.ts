import { describe, expect, test } from "vitest";
import { isLoopbackHost } from "../src/util.ts";

describe("mcp-loopback-host-range-padding", () => {
  test("mcp-loopback-host-range-padding", () => {
    expect(isLoopbackHost("127.0.0.2")).toBe(true);
    expect(isLoopbackHost(" localhost.. ")).toBe(true);
    expect(isLoopbackHost("127.0.0.999")).toBe(false);
    expect(isLoopbackHost("example.com")).toBe(false);
  });
});
