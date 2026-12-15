import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-assistant-grants-blank-person", () => {
  test("mcp-assistant-grants-blank-person", async () => {
    const store = new MemoryOAuthStore();
    await store.putClient({ id: "c1", secretHash: null, name: null, redirectUris: [], authMethod: "none", app: "ntwrk", surface: "full", kind: "dcr", createdAt: 0 } as never);
    await store.putGrant({ id: "g1", clientId: "c1", app: "ntwrk", phoneKey: "pk", personId: "", scopes: [], resource: "https://example.com", createdAt: 0, expiresAt: 10000, revokedAt: null } as never);
    expect(await store.assistantGrants("", 1000)).toEqual([]);
    expect((await store.assistantGrants("p1", 1000)).length).toBe(0);
  });
});
