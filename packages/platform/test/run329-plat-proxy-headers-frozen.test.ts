import { describe, expect, test } from "vitest";
import { PROXY_HEADERS } from "../src/proxy.ts";

describe("plat-proxy-headers-frozen", () => {
  test("plat-proxy-headers-frozen", () => {
    expect(Object.isFrozen(PROXY_HEADERS)).toBe(true);
    expect(PROXY_HEADERS.sig).toBe("x-network-proxy-sig");
  });
});
