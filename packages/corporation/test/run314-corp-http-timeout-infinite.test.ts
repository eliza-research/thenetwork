import { describe, expect, test } from "vitest";
import { corpRequest } from "../src/http.ts";

describe("corp-http-timeout-infinite", () => {
  test("corp-http-timeout-infinite", () => {
    const fetchImpl = (async () => new Response("{}", { status: 200 })) as never;
    await expect(corpRequest({ baseUrl: "http://127.0.0.1:9", timeoutMs: Infinity, fetchImpl }, "GET", "/x")).resolves.toMatchObject({ ok: true, status: 200 });
    await expect(corpRequest({ baseUrl: "http://127.0.0.1:9", timeoutMs: 1_000, fetchImpl }, "GET", "/x")).resolves.toMatchObject({ ok: true });
  });
});
