import { describe, expect, test } from "vitest";
import { isLoopbackHost } from "../src/util.ts";

describe("mcp-loopback-bracket-expanded", () => {
  test("mcp-loopback-bracket-expanded", () => {
    expect(isLoopbackHost("[0:0:0:0:0:0:0:1]")).toBe(true);
    expect(isLoopbackHost("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("example.com")).toBe(false);
  });
  test("run349 follow-up", () => {
    expect(isLoopbackHost("[0000:0000:0000:0000:0000:0000:0000:0001]")).toBe(true);
    expect(isLoopbackHost("[0:0:0:0:0:0:0:01]")).toBe(true);
    expect(isLoopbackHost("[0:0:0:0:0:0:0:2]")).toBe(false);
    expect(isLoopbackHost("::2")).toBe(false);
  });
});
