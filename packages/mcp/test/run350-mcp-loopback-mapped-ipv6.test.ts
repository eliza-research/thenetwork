import { describe, expect, test } from "vitest";
import { isLoopbackHost } from "../src/util.ts";

describe("mcp-loopback-mapped-ipv6", () => {
  test("mcp-loopback-mapped-ipv6", () => {
    expect(isLoopbackHost("[::ffff:127.0.0.1]")).toBe(true);
    expect(isLoopbackHost("::ffff:7f00:1")).toBe(true);
    expect(isLoopbackHost("[::ffff:8.8.8.8]")).toBe(false);
  });
});
