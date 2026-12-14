import { describe, expect, test } from "vitest";
import { corpRequest } from "../src/http.ts";

describe("corp-http-timeout-infinity", () => {
  test("corp-http-timeout-infinity", async () => {
    let signal: AbortSignal | undefined; const fetchImpl = async (url: string, init: { signal?: AbortSignal }) => { signal = init.signal; return new Response("{}"); }; await corpRequest({ baseUrl: "https://example.com", timeoutMs: Infinity, fetchImpl: fetchImpl as never }, "GET", "/x"); expect(signal).toBeUndefined();
    let signal2: AbortSignal | undefined; const fetchImpl2 = async (url: string, init: { signal?: AbortSignal }) => { signal2 = init.signal; return new Response("{}"); }; await corpRequest({ baseUrl: "https://example.com", timeoutMs: 5000, fetchImpl: fetchImpl2 as never }, "GET", "/x"); expect(signal2).toBeInstanceOf(AbortSignal);
  });
});
