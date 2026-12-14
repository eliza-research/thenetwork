import { describe, expect, test } from "vitest";
import { vi } from "vitest";
import { call } from "../src/api/client.ts";

describe("ui-client-error-prototype", () => {
  test("ui-client-error-prototype", () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "toString" }), { status: 400, headers: { "content-type": "application/json" } }));
    await expect(call("POST", "/api/x", {})).resolves.toEqual({ ok: false, error: "unknown", status: 400 });
    vi.unstubAllGlobals();
  });
});
