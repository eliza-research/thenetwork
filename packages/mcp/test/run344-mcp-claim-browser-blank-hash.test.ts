import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-claim-browser-blank-hash", () => {
  test("mcp-claim-browser-blank-hash", async () => {
    const store = new MemoryOAuthStore();
    await store.putAuthRequest({ id: "r1", e164: "+15551111111", personId: "p1", step: "consent", expiresAt: 10000, browserHash: "" } as never);
    expect(await store.claimAuthRequestBrowser("r1", "  ", 100)).toBeUndefined();
    expect((await store.getAuthRequest("r1"))?.browserHash).toBe("");
    expect((await store.claimAuthRequestBrowser("r1", "hash1", 100))?.browserHash).toBe("hash1");
  });
});
