import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-signup-draft-prepared-after-delete", () => {
  test("mcp-signup-draft-prepared-after-delete", async () => {
    const store = new MemoryOAuthStore(); store.grants.set("g1", { id: "g1", app: "peon", phoneKey: "pk", expiresAt: 9999, revokedAt: null, scopes: ["profile:write"] } as never); const draft = { grantId: "g1", app: "peon", phoneKey: "pk", expiresAt: 9999, fields: {} }; await expect(store.putSignupDraft(draft as never, 1000)).resolves.toBe(true); await store.deleteSignupDrafts("pk", "peon"); await expect(store.putSignupDraft(draft as never, 1000)).resolves.toBe(true);
    await expect(store.putSignupDraft(draft as never, 1000)).resolves.toBe(false);
  });
});
