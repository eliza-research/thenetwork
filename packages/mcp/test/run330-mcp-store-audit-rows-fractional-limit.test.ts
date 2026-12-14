import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-store-audit-rows-fractional-limit", () => {
  test("mcp-store-audit-rows-fractional-limit", async () => {
    const store = new MemoryOAuthStore(); for (let i = 0; i < 3; i++) await store.audit({ at: i, kind: "test", clientId: null, grantId: null, app: null, detail: null } as never); expect(await store.auditRows(0.5)).toHaveLength(0); expect(await store.auditRows(Number.NaN)).toHaveLength(0);
    expect(await store.auditRows(2)).toHaveLength(2);
  });
});
