import { describe, expect, test } from "vitest";
import { isLoopbackUrl } from "../src/twin-fetch.ts";

describe("isLoopbackUrl canonical loopback hosts", () => {
  test("a trailing-dot localhost and the 127/8 range are loopback", () => {
    expect(isLoopbackUrl("http://localhost.:4900/x")).toBe(true);
    expect(isLoopbackUrl("http://127.0.0.2:4900/x")).toBe(true);
    expect(isLoopbackUrl("https://127.1.2.3/x")).toBe(true);
  });

  test("lookalike and public hosts stay external", () => {
    expect(isLoopbackUrl("http://localhost.evil.com/x")).toBe(false);
    expect(isLoopbackUrl("http://128.0.0.1/x")).toBe(false);
    expect(isLoopbackUrl("http://example.com/x")).toBe(false);
    expect(isLoopbackUrl("ws://127.0.0.1/x")).toBe(false);
  });
});
