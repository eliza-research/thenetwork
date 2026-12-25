import { describe, expect, test } from "vitest";
import { isPrivateOrLoopbackHost } from "../src/dev-loopback.ts";

describe("isPrivateOrLoopbackHost numeric host spellings", () => {
  test("leading-zero and shorthand numeric hosts fail closed", () => {
    expect(isPrivateOrLoopbackHost("0177.0.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("010.0.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("127.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("192.168.1")).toBe(true);
  });

  test("plain public addresses and names still pass", () => {
    expect(isPrivateOrLoopbackHost("8.8.8.8")).toBe(false);
    expect(isPrivateOrLoopbackHost("example.com")).toBe(false);
    expect(isPrivateOrLoopbackHost("127.0.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("10.0.0.1")).toBe(true);
  });
});
