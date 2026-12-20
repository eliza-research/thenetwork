import { afterEach, describe, expect, it, vi } from "vitest";
import { call } from "../src/api/client.ts";

afterEach(() => { vi.unstubAllGlobals(); });

describe("join api error code", () => {
  it("a padded error code still maps to its own error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "  invalid_phone  " }), { status: 400, headers: { "content-type": "application/json" } })));
    await expect(call("POST", "/api/join", {})).resolves.toEqual({ ok: false, error: "invalid_phone", status: 400 });
  });
  it("an unknown padded code is still unknown", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "  nope  " }), { status: 400, headers: { "content-type": "application/json" } })));
    await expect(call("POST", "/api/join", {})).resolves.toEqual({ ok: false, error: "unknown", status: 400 });
  });
});
