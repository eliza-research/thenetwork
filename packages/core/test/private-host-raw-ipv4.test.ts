import { describe, expect, test } from "vitest";
import { isPrivateOrLoopbackHost } from "../src/dev-loopback.ts";

describe("isPrivateOrLoopbackHost raw IPv4 forms", () => {
  test("hex, octal and short forms of loopback/private addresses are private", () => {
    expect(isPrivateOrLoopbackHost("0x7f.0.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("127.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("0177.0.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("192.168.257")).toBe(true);
    expect(isPrivateOrLoopbackHost("10.1")).toBe(true);
  });

  test("an all-numeric dotted host that does not parse fails closed", () => {
    expect(isPrivateOrLoopbackHost("08.0.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("1.2.3.4.5")).toBe(true);
  });

  test("public numeric and named hosts stay public", () => {
    expect(isPrivateOrLoopbackHost("8.8.2056")).toBe(false);
    expect(isPrivateOrLoopbackHost("example.com")).toBe(false);
  });
});
