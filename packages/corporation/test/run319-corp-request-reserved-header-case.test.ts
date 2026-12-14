import { describe, expect, test } from "vitest";
import { corpRequest } from "../src/http.ts";

describe("corp-request-reserved-header-case", () => {
  test("corp-request-reserved-header-case", () => {
    let seen: Record<string,string> = {}; const fetchImpl = async (_u: string, init?: RequestInit) => { seen = init?.headers as Record<string,string>; return new Response("{}", { status: 200 }); };
    await corpRequest({ baseUrl: "https://corp.test", bearerToken: "real", fetchImpl: fetchImpl as never, headers: { Authorization: "Bearer forged", "IDEMPOTENCY-KEY": "forged" } }, "POST", "/x", {}, { idempotencyKey: "real-key" });
    expect(seen.Authorization).toBeUndefined(); expect(seen.authorization).toBe("Bearer real"); expect(seen["Idempotency-Key"]).toBe("real-key");
  });
});
