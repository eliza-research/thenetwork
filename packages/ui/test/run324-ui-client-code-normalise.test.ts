import { describe, expect, test } from "vitest";
import { call } from "../src/api/client.ts";

describe("ui-client-code-normalise", () => {
  test("ui-client-code-normalise", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: " Invalid_Code " }), { status: 400 })) as never;
    await expect(call("POST", "/api/auth/otp/verify", {})).resolves.toMatchObject({ ok: false, error: "invalid_code" });
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "invalid_code" }), { status: 400 })) as never;
    await expect(call("POST", "/api/auth/otp/verify", {})).resolves.toMatchObject({ ok: false, error: "invalid_code" });
  });
});
