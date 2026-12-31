import { describe, expect, test } from "vitest";
import { isLoopbackHost } from "../src/util.ts";

describe("isLoopbackHost 127/8 block", () => {
  test("reads the whole 127/8 block as loopback, like core's isLoopbackHostname", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.0.0.2")).toBe(true);
    expect(isLoopbackHost("127.1.2.3")).toBe(true);
    expect(isLoopbackHost("127.255.255.254")).toBe(true);
  });
  test("keeps public and malformed 127-prefixed hosts out", () => {
    expect(isLoopbackHost("128.0.0.1")).toBe(false);
    expect(isLoopbackHost("127.0.0.256")).toBe(false);
    expect(isLoopbackHost("127.0.0")).toBe(false);
    expect(isLoopbackHost("127.0.0.1.5")).toBe(false);
    expect(isLoopbackHost("127.example.com")).toBe(false);
    expect(isLoopbackHost("example.com")).toBe(false);
  });
});
