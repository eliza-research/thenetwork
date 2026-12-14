import { describe, expect, test } from "vitest";
import { isPrivateOrLoopbackHost } from "../src/dev-loopback.ts";

describe("core-devloopback-octal-ipv4", () => {
  test("core-devloopback-octal-ipv4", () => {
    expect(isPrivateOrLoopbackHost("0177.0.0.1")).toBe(true); expect(isPrivateOrLoopbackHost("127.1")).toBe(true); expect(isPrivateOrLoopbackHost("0x7f.1")).toBe(true); expect(isPrivateOrLoopbackHost("10.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("8.8.8.8")).toBe(false); expect(isPrivateOrLoopbackHost("example.com")).toBe(false);
  });
});
