import { afterEach, describe, expect, test, vi } from "vitest";
import { call } from "../src/api/client.ts";

afterEach(() => { vi.unstubAllGlobals(); });

describe("api client error mapping", () => {
  test("an error code named like an Object member is unknown, not the inherited member", async () => {
    for (const code of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
      vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: code }), {
        status: 400, headers: { "content-type": "application/json" },
      }))));
      expect(await call("POST", "/api/join", {})).toEqual({ ok: false, error: "unknown", status: 400 });
    }
  });

  test("a listed platform error code still maps to its page error", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: "invalid_phone" }), {
      status: 400, headers: { "content-type": "application/json" },
    }))));
    expect(await call("POST", "/api/join", {})).toEqual({ ok: false, error: "invalid_phone", status: 400 });
  });
});
