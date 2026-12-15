import { describe, expect, test } from "vitest";
import { corpRequest } from "../src/http.ts";

describe("corp-request-encoded-dot-segment", () => {
  test("corp-request-encoded-dot-segment", async () => {
    let called = false;
    const fetchImpl = async () => { called = true; return new Response("{}"); };
    await expect(corpRequest({ baseUrl: "https://corp.example/mock/corp/treasury", fetchImpl: fetchImpl as never }, "GET", "/%2e%2e/admin")).rejects.toThrow("base-relative");
    expect(called).toBe(false);
  });
  test("run349 follow-up", async () => {
    let called = false;
    const fetchImpl = async () => { called = true; return new Response("{}"); };
    await expect(corpRequest({ baseUrl: "https://corp.example/mock/corp/treasury", fetchImpl: fetchImpl as never }, "GET", "/%252e%252e/admin")).rejects.toThrow("base-relative");
    expect(called).toBe(false);
    const ok = await corpRequest({ baseUrl: "https://corp.example/mock/corp/treasury", fetchImpl: fetchImpl as never }, "GET", "/files/a%20b?name=x%2fy");
    expect(ok.ok).toBe(true);
    expect(called).toBe(true);
  });
});
