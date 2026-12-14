import { describe, expect, test } from "vitest";
import { call } from "../src/api/client.ts";

describe("ui-client-circular-body", () => {
  test("ui-client-circular-body", async () => {
    const body: Record<string, unknown> = {}; body.self = body; await expect(call("POST", "/api/join", body)).resolves.toEqual({ ok: false, error: "api_unreachable", status: 0 });
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as never; await expect(call("POST", "/api/join", { firstName: "Maya" })).resolves.toMatchObject({ ok: true });
  });
});
