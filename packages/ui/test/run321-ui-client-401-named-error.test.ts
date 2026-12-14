import { describe, expect, test } from "vitest";
import { call } from "../src/api/client.ts";

describe("ui-client-401-named-error", () => {
  test("ui-client-401-named-error", () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "cloud_auth_required" }), { status: 401 })) as never;
    await expect(call("GET", "/api/me")).resolves.toMatchObject({ ok: false, error: "cloud_auth_required", status: 401 });
    globalThis.fetch = (async () => new Response("{}", { status: 401 })) as never;
    await expect(call("GET", "/api/me")).resolves.toMatchObject({ ok: false, error: "unauthorized" });
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "invalid_code" }), { status: 429 })) as never;
    await expect(call("POST", "/api/auth/otp/verify", {})).resolves.toMatchObject({ ok: false, error: "rate_limited" });
  });
});
