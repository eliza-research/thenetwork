import { describe, expect, test } from "vitest";
import { call } from "../src/api/client.ts";

describe("ui-client-204-ok", () => {
  test("ui-client-204-ok", () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
    expect(await call("POST", "/api/me/domains", {})).toEqual({ ok: true, data: {} });
  });
});
