import { describe, expect, test } from "vitest";
import { corpRequest } from "../src/http.ts";

describe("corp-http-base-url-trim", () => {
  test("corp-http-base-url-trim", async () => {
    let url = ""; const fetchImpl = async (input: string) => { url = input; return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }); }; await corpRequest({ baseUrl: " https://example.test/api/ ", fetchImpl } as never, "GET", "/things"); expect(url).toBe("https://example.test/api/things"); await expect(corpRequest({ baseUrl: "   ", fetchImpl } as never, "GET", "/things")).rejects.toThrow(/baseUrl/);
    let url2 = ""; const fetchImpl2 = async (input: string) => { url2 = input; return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }); }; await corpRequest({ baseUrl: "https://example.test/api", fetchImpl: fetchImpl2 } as never, "GET", "/things"); expect(url2).toBe("https://example.test/api/things");
  });
});
