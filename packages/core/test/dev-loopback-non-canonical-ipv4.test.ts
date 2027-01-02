import { describe, expect, test } from "vitest";
import { isLoopbackHostname, isPrivateOrLoopbackHost } from "../src/dev-loopback.ts";

describe("isPrivateOrLoopbackHost non-canonical IPv4 literals", () => {
  test("fails closed on octal, hex, and shorthand IPv4 hostnames", () => {
    for (const host of [
      "0177.0.0.1",
      "012.0.0.1",
      "0127.0.0.1",
      "127.0.0.01",
      "127.1",
      "10.1",
      "192.168.1",
      "169.254.43518",
      "0x7f.0.0.1",
      "0x7f.1",
      "127.0x",
      "0x.0.0.1",
      "2130706433",
      "0x7f000001",
      "[::ffff:0177.0.0.1]",
    ]) {
      expect(isPrivateOrLoopbackHost(host)).toBe(true);
    }
  });

  test("does not treat octal-prefixed 0127.0.0.1 as canonical 127/8 loopback", () => {
    expect(isLoopbackHostname("0127.0.0.1")).toBe(false);
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("127.0.0.2")).toBe(true);
  });

  test("keeps canonical public IPv4 literals and public hostnames allowed", () => {
    for (const host of [
      "8.8.8.8",
      "1.1.1.1",
      "example.com",
      "0x7f.example.com",
      "123.example.com",
      "[2606:4700:4700:0:0:0:1.1.1.1]",
      "2606:4700:4700::1.1.1.1",
    ]) {
      expect(isPrivateOrLoopbackHost(host)).toBe(false);
    }
  });
});
