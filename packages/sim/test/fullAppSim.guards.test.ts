import { describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { FullAppSimBrowser, SimElizaGateway, simPhone } from "../src/fullAppSim.ts";

describe("fullAppSim browser, gateway, and phone guards", () => {
  it("parses cookie attributes accurately in FullAppSimBrowser.take", () => {
    const browser = new FullAppSimBrowser();
    const res1 = new Response(null);
    res1.headers.append("set-cookie", "sid=abc123; Path=/max-age=0; HttpOnly");
    res1.headers.append("set-cookie", "=empty-name; Path=/");
    browser.take(res1);
    expect(browser.jar.get("sid")).toBe("abc123");
    expect(browser.jar.has("")).toBe(false);

    const res2 = new Response(null);
    res2.headers.append("set-cookie", "sid=abc123; Max-Age=-1; Path=/");
    browser.take(res2);
    expect(browser.jar.has("sid")).toBe(false);

    const res3 = new Response(null);
    res3.headers.append("set-cookie", "tok=xyz; Path=/");
    browser.take(res3);
    expect(browser.jar.get("tok")).toBe("xyz");

    const res4 = new Response(null);
    res4.headers.append("set-cookie", "tok=xyz; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/");
    browser.take(res4);
    expect(browser.jar.has("tok")).toBe(false);
  });

  it("handles non-JSON responses and rejects non-finite receivedAt in SimElizaGateway.sendTurn", async () => {
    const clock = new SimClock(Date.UTC(2026, 9, 8, 13, 30));
    const gw = new SimElizaGateway(
      "http://127.0.0.1:1",
      "secret-key-0123456789abcdef0123456789abcdef",
      clock,
      "+12125550100",
    );

    await expect(
      gw.sendTurn({ from: "+12125551001", text: "hi", receivedAt: Number.NaN }),
    ).rejects.toThrow(RangeError);

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("<html>502 Bad Gateway</html>", { status: 502 })) as typeof fetch;
    try {
      const result = await gw.sendTurn({ from: "+12125551001", text: "hi" });
      expect(result.status).toBe(502);
      expect(result.body).toEqual({ raw: "<html>502 Bad Gateway</html>" });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("validates simPhone index bounds to stay within 4-digit E.164 suffix", () => {
    expect(simPhone(0)).toBe("+12125551000");
    expect(simPhone(8999)).toBe("+12125559999");
    expect(() => simPhone(-1)).toThrow(RangeError);
    expect(() => simPhone(9000)).toThrow(RangeError);
    expect(() => simPhone(1.5)).toThrow(RangeError);
    expect(() => simPhone(Number.NaN)).toThrow(RangeError);
  });
});
