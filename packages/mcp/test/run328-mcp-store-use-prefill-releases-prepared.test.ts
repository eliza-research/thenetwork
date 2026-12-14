import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-store-use-prefill-releases-prepared", () => {
  test("mcp-store-use-prefill-releases-prepared", async () => {
    const store = new MemoryOAuthStore(); store.grants.set("g1", { id: "g1", clientId: "c1", app: "ntwrk", phoneKey: "pk", personId: null, scopes: ["profile:write"], resource: "r", createdAt: 0, expiresAt: 100000, revokedAt: null } as never); const draft = { grantId: "g1", app: "ntwrk", phoneKey: "pk", fields: { firstName: "Ada" }, expiresAt: 1000 } as never; expect(await store.putSignupDraft(draft, 0)).toBe(true); expect(await store.useSignupPrefill({ clientId: "c1", app: "ntwrk", phoneKey: "pk", personId: null, ageAllowed: true }, () => 10)).toEqual({ firstName: "Ada" }); expect(await store.putSignupDraft({ ...(draft as object), expiresAt: 5000 } as never, 20)).toBe(true);
    const store2 = new MemoryOAuthStore(); store2.grants.set("g1", { id: "g1", clientId: "c1", app: "ntwrk", phoneKey: "pk", personId: null, scopes: ["profile:write"], resource: "r", createdAt: 0, expiresAt: 100000, revokedAt: null } as never); const draft2 = { grantId: "g1", app: "ntwrk", phoneKey: "pk", fields: { firstName: "Ada" }, expiresAt: 1000 } as never; expect(await store2.putSignupDraft(draft2, 0)).toBe(true); expect(await store2.putSignupDraft(draft2, 0)).toBe(false);
  });
});
