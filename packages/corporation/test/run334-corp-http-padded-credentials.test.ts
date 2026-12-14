import { describe, expect, test } from "vitest";
import { corpRequest } from "../src/http.ts";

describe("corp-http-padded-credentials", () => {
  test("corp-http-padded-credentials", async () => {
    const seen: Record<string, string>[] = []; const fetchImpl = (async (_url: string, init?: RequestInit) => { seen.push(init?.headers as Record<string, string>); return new Response("{}"); }) as never;
    await corpRequest({ baseUrl: "https://example.com", session: "  s1  ", bearerToken: "  tok  ", fetchImpl }, "GET", "/x", undefined, { idempotencyKey: "  key1  " });
    expect(seen[0]!["x-mock-session"]).toBe("s1"); expect(seen[0]!.authorization).toBe("Bearer tok"); expect(seen[0]!["Idempotency-Key"]).toBe("key1");
    await corpRequest({ baseUrl: "https://example.com", session: "   ", bearerToken: " ", fetchImpl }, "GET", "/x", undefined, { idempotencyKey: " " }); expect(seen[1]!["x-mock-session"]).toBeUndefined(); expect(seen[1]!.authorization).toBeUndefined(); expect(seen[1]!["Idempotency-Key"]).toBeUndefined();
  });
});
