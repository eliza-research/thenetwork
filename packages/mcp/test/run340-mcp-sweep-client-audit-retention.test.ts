import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-sweep-client-audit-retention", () => {
  test("mcp-sweep-client-audit-retention", async () => {
    const store = new MemoryOAuthStore();
    await store.putClient({ id: "c1", secretHash: null, name: null, redirectUris: [], authMethod: "none", app: "ntwrk", surface: "full", kind: "dcr", createdAt: 0 } as never);
    await store.audit({ at: 0, kind: "consent_granted", clientId: "c1", grantId: "g1", app: "ntwrk", detail: null });
    await store.sweep(10 * 86_400_000);
    expect(await store.getClient("c1")).toBeUndefined();
  });
});
