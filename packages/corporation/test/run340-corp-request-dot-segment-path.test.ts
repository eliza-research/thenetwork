import { describe, expect, test } from "vitest";
import { corpRequest } from "../src/http.ts";

describe("corp-request-dot-segment-path", () => {
  test("corp-request-dot-segment-path", async () => {
    let called = false; const fetchImpl = async () => { called = true; return new Response("{}"); };
    await expect(corpRequest({ baseUrl: "https://host/mock/corp/treasury", fetchImpl } as never, "GET", "/../sponsorship/cohorts")).rejects.toThrow("base-relative");
    expect(called).toBe(false);
    await expect(corpRequest({ baseUrl: "https://host/mock/corp/treasury", fetchImpl } as never, "GET", "/\t../sponsorship/cohorts")).rejects.toThrow("base-relative");
    await expect(corpRequest({ baseUrl: "https://host/mock/corp/treasury", fetchImpl } as never, "GET", "/\n../sponsorship/cohorts")).rejects.toThrow("base-relative");
    await expect(corpRequest({ baseUrl: "https://host/mock/corp/treasury", fetchImpl } as never, "GET", "/\r../sponsorship/cohorts")).rejects.toThrow("base-relative");
    expect(called).toBe(false);
  });
});
