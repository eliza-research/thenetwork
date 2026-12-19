import { describe, expect, test } from "vitest";
import { isPrivateOrLoopbackHost, resolvePublicHttpsUrl } from "../src/dev-loopback.ts";

describe("isPrivateOrLoopbackHost non-global IPv6", () => {
  test("rejects IPv6 literals outside global unicast 2000::/3", () => {
    for (const host of ["[4000::1]", "[5f00::1]", "[6000::1]"]) {
      expect(isPrivateOrLoopbackHost(host)).toBe(true);
      expect(resolvePublicHttpsUrl(`https://${host}/hook`)).toBeUndefined();
    }
  });

  test("keeps global IPv6 literals allowed", () => {
    expect(isPrivateOrLoopbackHost("[2606:4700:4700::1111]")).toBe(false);
    expect(isPrivateOrLoopbackHost("[2001:4860:4860::8888]")).toBe(false);
  });

  test("rejects special-use IPv6 blocks inside 2000::/3", () => {
    for (const host of ["[2001:2::1]", "[2001:2:0:ffff::1]", "[3fff::1]", "[3fff:0fff::1]"]) {
      expect(isPrivateOrLoopbackHost(host)).toBe(true);
      expect(resolvePublicHttpsUrl(`https://${host}/hook`)).toBeUndefined();
    }
    expect(isPrivateOrLoopbackHost("[3fff:1000::1]")).toBe(false);
    expect(isPrivateOrLoopbackHost("[2001:2:1::1]")).toBe(false);
  });

  test("rejects special-use domain suffixes", () => {
    for (const host of [
      "router.home.arpa",
      "home.arpa",
      "x.invalid",
      "x.test",
      "x.example",
      "x.onion",
      "x.alt",
      "x.invalid.",
    ]) {
      expect(isPrivateOrLoopbackHost(host)).toBe(true);
      expect(resolvePublicHttpsUrl(`https://${host}/hook`)).toBeUndefined();
    }
    expect(isPrivateOrLoopbackHost("example.com")).toBe(false);
    expect(isPrivateOrLoopbackHost("alt.example.com")).toBe(false);
  });
});
