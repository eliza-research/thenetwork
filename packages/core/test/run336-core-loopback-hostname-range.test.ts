import { describe, expect, test } from "vitest";
import { isLoopbackHostname } from "../src/dev-loopback.ts";

describe("core-loopback-hostname-range", () => {
  test("core-loopback-hostname-range", () => {
    expect(isLoopbackHostname("127.0.0.2")).toBe(true); expect(isLoopbackHostname("127.53.0.9")).toBe(true); expect(isLoopbackHostname("localhost.")).toBe(true); expect(isLoopbackHostname("app.localhost")).toBe(true);
    expect(isLoopbackHostname("127.0.0.1")).toBe(true); expect(isLoopbackHostname("example.com")).toBe(false); expect(isLoopbackHostname("128.0.0.1")).toBe(false);
  });
});
