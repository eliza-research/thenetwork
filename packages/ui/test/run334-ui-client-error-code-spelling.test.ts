import { describe, expect, test } from "vitest";
import { call } from "../src/api/client.ts";

describe("ui-client-error-code-spelling", () => {
  test("ui-client-error-code-spelling", async () => {
    (globalThis as { fetch?: unknown }).fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: " RATE_LIMITED " }) }); expect(await call("POST", "/api/join", {})).toEqual({ ok: false, error: "rate_limited", status: 400 });
    (globalThis as { fetch?: unknown }).fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: "mystery" }) }); expect(await call("POST", "/api/join", {})).toEqual({ ok: false, error: "unknown", status: 400 }); (globalThis as { fetch?: unknown }).fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: " CONSTRUCTOR " }) }); expect(await call("POST", "/api/join", {})).toEqual({ ok: false, error: "unknown", status: 400 });
  });
});
