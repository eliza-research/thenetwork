import { describe, expect, test } from "vitest";
import { corpRequest } from "../src/http.ts";

describe("corp-http-blank-base-url", () => {
  test("corp-http-blank-base-url", async () => {
    let calls = 0; const fetchImpl = async () => { calls++; return new Response("{}"); }; await expect(corpRequest({ baseUrl: "  ", fetchImpl: fetchImpl as never }, "GET", "/x")).rejects.toThrow(/baseUrl/); expect(calls).toBe(0);
    const res = await corpRequest({ baseUrl: " https://example.com/ ", fetchImpl: (async (url: string) => new Response(JSON.stringify({ url }))) as never }, "GET", "/x"); expect((res.data as { url: string }).url).toBe("https://example.com/x");
  });
});
