import { describe, expect, test } from "vitest";
import { corpRequest } from "../src/http.ts";

describe("corp-request-encoded-dot-segment", () => {
  test("corp-request-encoded-dot-segment", async () => {
    let called = false;
    const fetchImpl = async () => { called = true; return new Response("{}"); };
    await expect(corpRequest({ baseUrl: "https://corp.example/mock/corp/treasury", fetchImpl: fetchImpl as never }, "GET", "/%2e%2e/admin")).rejects.toThrow("base-relative");
    expect(called).toBe(false);
  });
});
