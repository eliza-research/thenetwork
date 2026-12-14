import { describe, expect, test } from "vitest";
import { isLoopbackHost } from "../src/util.ts";

describe("mcp-loopback-ipv6-expanded", () => {
  test("mcp-loopback-ipv6-expanded", () => {
    expect(isLoopbackHost("[0:0:0:0:0:0:0:1]")).toBe(true);
    expect(isLoopbackHost("0:0:0:0:0:0:0:1")).toBe(true);
  });
});
