import { describe, expect, test } from "vitest";
import { proxySignature } from "../src/proxy.ts";

describe("plat-proxy-newline-fields", () => {
  test("plat-proxy-newline-fields", async () => {
    const a = await proxySignature("secret", { method: "GET", path: "/a\nslop.date", host: "x", ip: "1.2.3.4", ts: 1 }); const b = await proxySignature("secret", { method: "GET", path: "/a", host: "slop.date\nx", ip: "1.2.3.4", ts: 1 }); expect(a).not.toBe(b);
    const c = await proxySignature("secret", { method: "GET", path: "/a", host: "slop.date", ip: "1.2.3.4", ts: 1 }); expect(c).toBe(await proxySignature("secret", { method: "GET", path: "/a", host: "slop.date", ip: "1.2.3.4", ts: 1 }));
  });
});
