import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-update-auth-blank-fields", () => {
  test("mcp-update-auth-blank-fields", async () => {
    const store = new MemoryOAuthStore();
    await store.putAuthRequest({ id: "r1", e164: "+15551111111", personId: "p1", step: "consent", expiresAt: 10000, browserHash: "" } as never);
    await store.updateAuthRequest("r1", { e164: "  ", personId: " " } as never);
    const saved = await store.getAuthRequest("r1");
    expect(saved?.e164).toBe("+15551111111");
    expect(saved?.personId).toBe("p1");
    await store.updateAuthRequest("r1", { e164: null, personId: "\u200B", step: "  " } as never);
    const saved2 = await store.getAuthRequest("r1");
    expect(saved2?.e164).toBe("+15551111111");
    expect(saved2?.personId).toBe("p1");
    expect(saved2?.step).toBe("consent");
  });
});
