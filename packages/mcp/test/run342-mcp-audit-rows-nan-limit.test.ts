import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-audit-rows-nan-limit", () => {
  test("mcp-audit-rows-nan-limit", async () => {
    const store = new MemoryOAuthStore();
    for (let i = 0; i < 3; i++) await store.audit({ at: i, kind: "grant", clientId: null, grantId: null, app: null, detail: String(i) } as never);
    expect(await store.auditRows(Number.NaN)).toHaveLength(3);
    expect(await store.auditRows(2)).toHaveLength(2);
    expect(await store.auditRows(0)).toHaveLength(0);
    expect(await store.auditRows(10)).toHaveLength(3);
  });
});
