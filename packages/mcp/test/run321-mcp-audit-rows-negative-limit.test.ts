import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-audit-rows-negative-limit", () => {
  test("mcp-audit-rows-negative-limit", () => {
    const store = new MemoryOAuthStore();
    await store.audit({ at: 1, kind: "consent_granted", clientId: "c1", grantId: null, app: null, detail: null });
    await store.audit({ at: 2, kind: "consent_denied", clientId: "c1", grantId: null, app: null, detail: null });
    await expect(store.auditRows(-1)).resolves.toEqual([]);
    await expect(store.auditRows(NaN)).resolves.toEqual([]);
    await expect(store.auditRows(1)).resolves.toHaveLength(1);
  });
});
