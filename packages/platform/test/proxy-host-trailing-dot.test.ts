import { describe, expect, test } from "vitest";
import { PROXY_HEADERS, signProxyHeaders, verifyProxyHeaders } from "../src/proxy.ts";

const SECRET = "p".repeat(40);

describe("proxy host trailing dot", () => {
  test("a router configured with a trailing-dot host verifies as the bare host", async () => {
    const t = Math.floor(Date.now() / 1000);
    const headers = await signProxyHeaders(SECRET, {
      method: "POST", path: "/api/auth/otp/start", host: "SLOP.DATE.", ip: "203.0.113.5", ts: t,
    });
    expect(headers[PROXY_HEADERS.host]).toBe("slop.date");
    const req = new Request("http://127.0.0.1:8790/api/auth/otp/start", { method: "POST", headers });
    expect(await verifyProxyHeaders(req, SECRET, t)).toEqual({ ip: "203.0.113.5", host: "slop.date" });
  });

  test("the dotted and bare spellings are the same signed host, another host still fails", async () => {
    const t = Math.floor(Date.now() / 1000);
    const headers = await signProxyHeaders(SECRET, {
      method: "POST", path: "/api/auth/otp/start", host: "slop.date", ip: "203.0.113.5", ts: t,
    });
    const dotted = new Request("http://127.0.0.1:8790/api/auth/otp/start", {
      method: "POST", headers: { ...headers, [PROXY_HEADERS.host]: "slop.date." },
    });
    expect(await verifyProxyHeaders(dotted, SECRET, t)).toEqual({ ip: "203.0.113.5", host: "slop.date" });
    const other = new Request("http://127.0.0.1:8790/api/auth/otp/start", {
      method: "POST", headers: { ...headers, [PROXY_HEADERS.host]: "peon.biz." },
    });
    expect(await verifyProxyHeaders(other, SECRET, t)).toBeUndefined();
  });
});
