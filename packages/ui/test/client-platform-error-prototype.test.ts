import { afterEach, describe, expect, it, vi } from "vitest";
import { call } from "../src/api/client.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("call platform error mapping", () => {
  it("an error code that names an Object prototype member is unknown, not that member", async () => {
    for (const code of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: code }), { status: 400 }));
      expect(await call("POST", "/api/join", {})).toEqual({ ok: false, error: "unknown", status: 400 });
    }
  });

  it("a known platform error code still maps to its page error", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "invalid_phone" }), { status: 400 }));
    expect(await call("POST", "/api/join", {})).toEqual({ ok: false, error: "invalid_phone", status: 400 });
  });
});
