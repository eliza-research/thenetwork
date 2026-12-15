import { describe, expect, test } from "vitest";
import { isLoopbackHost } from "../src/util.ts";

describe("mcp-loopback-host-port", () => {
  test("mcp-loopback-host-port", () => {
    expect(isLoopbackHost("localhost:5101")).toBe(true);
    expect(isLoopbackHost("127.0.0.1:5101")).toBe(true);
    expect(isLoopbackHost("example.com:5101")).toBe(false);
    expect(isLoopbackHost("localhost")).toBe(true);
  });
});
