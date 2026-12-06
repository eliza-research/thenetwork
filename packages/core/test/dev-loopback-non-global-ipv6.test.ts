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
});
