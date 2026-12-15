import { describe, expect, test } from "vitest";
import { signProxyHeaders, verifyProxyHeaders } from "../src/proxy.ts";

describe("plat-proxy-method-padded", () => {
  test("plat-proxy-method-padded", async () => {
    const headers = await signProxyHeaders("secret", { method: " get ", path: "/x", host: "slop.date", ip: "1.2.3.4", ts: 1000 });
    const req = new Request("https://slop.date/x", { method: "GET", headers });
    expect(await verifyProxyHeaders(req, "secret", 1000)).toEqual({ ip: "1.2.3.4", host: "slop.date" });
  });
});
