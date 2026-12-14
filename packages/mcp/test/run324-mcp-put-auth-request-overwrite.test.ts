import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-put-auth-request-overwrite", () => {
  test("mcp-put-auth-request-overwrite", async () => {
    const store = new MemoryOAuthStore(); await store.putAuthRequest({ id: "r1", step: "phone" } as never); await expect(store.putAuthRequest({ id: "r1", step: "code" } as never)).rejects.toThrow("already exists"); await expect(store.getAuthRequest("r1")).resolves.toMatchObject({ step: "phone" });
    await store.putAuthRequest({ id: "r2", step: "phone" } as never); await expect(store.getAuthRequest("r2")).resolves.toMatchObject({ step: "phone" });
  });
});
