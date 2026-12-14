import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-audit-rows-limit-zero", () => {
  test("mcp-audit-rows-limit-zero", () => {
    const store = new MemoryOAuthStore();
    await store.audit({ at: 1, kind: "consent_granted", clientId: "c1", grantId: "g1", app: "ntwrk", detail: null });
    expect(await store.auditRows(0)).toEqual([]);
    expect(await store.auditRows(-1)).toEqual([]);
    expect(await store.auditRows(1)).toHaveLength(1);
  });
});
