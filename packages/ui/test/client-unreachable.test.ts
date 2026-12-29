import { afterEach, describe, expect, test, vi } from "vitest";
import { call } from "../src/api/client.ts";
import { readApp } from "../src/api/join.ts";

const answerWith = (status: number, body: unknown) => {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  }));
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("join API edge answers", () => {
  test("502/503/504 edge answers read as unreachable", async () => {
    for (const status of [502, 503, 504]) {
      answerWith(status, { ok: false });
      expect(await call("GET", "/api/app")).toEqual({ ok: false, error: "api_unreachable", status });
    }
  });

  test("503 proxy_not_configured reads as unreachable and readApp reports unreachable", async () => {
    answerWith(503, { ok: false, error: "proxy_not_configured" });
    expect(await call("GET", "/api/app")).toEqual({ ok: false, error: "api_unreachable", status: 503 });
    answerWith(503, { ok: false, error: "proxy_not_configured" });
    expect(await readApp()).toEqual({ read: false, unreachable: true });
  });

  test("a named refusal keeps its own error", async () => {
    answerWith(503, { ok: false, error: "cloud_auth_unavailable" });
    expect(await call("GET", "/api/app")).toEqual({ ok: false, error: "cloud_auth_unavailable", status: 503 });
  });

  test("a 500 answer stays a server error", async () => {
    answerWith(500, { ok: false });
    expect(await call("GET", "/api/app")).toEqual({ ok: false, error: "server", status: 500 });
  });
});
