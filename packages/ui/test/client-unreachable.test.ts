// spec/browserJoin.md, "Join in the browser"
import { afterEach, describe, expect, it, vi } from "vitest";
import { call } from "../src/api/client.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("join API edge answers", () => {
  it("a 502, 503 or 504 answer with no known code reads as unreachable", async () => {
    for (const status of [502, 503, 504]) {
      vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json({ ok: false }, { status }))));
      await expect(call("GET", "/api/app")).resolves.toEqual({ ok: false, error: "api_unreachable", status });
    }
  });

  it("the proxy's own 503 code reads as unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json({ ok: false, error: "proxy_not_configured" }, { status: 503 }))));
    await expect(call("GET", "/api/app")).resolves.toEqual({ ok: false, error: "api_unreachable", status: 503 });
  });

  it("a named 503 refusal keeps its own error", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json({ ok: false, error: "cloud_auth_unavailable" }, { status: 503 }))));
    await expect(call("POST", "/api/auth/cloud/start", {})).resolves.toEqual({ ok: false, error: "cloud_auth_unavailable", status: 503 });
  });
});
