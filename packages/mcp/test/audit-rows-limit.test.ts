import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("MemoryOAuthStore auditRows limit", () => {
  test("a zero limit returns no rows, matching PgOAuthStore's SQL LIMIT 0", async () => {
    const store = new MemoryOAuthStore();
    await store.audit({ at: 1, kind: "client_registered", clientId: "c1", grantId: null, app: null, detail: null });
    await store.audit({ at: 2, kind: "consent_granted", clientId: "c1", grantId: "g1", app: null, detail: null });
    expect(await store.auditRows(0)).toEqual([]);
    expect((await store.auditRows(1)).map(row => row.kind)).toEqual(["consent_granted"]);
    expect((await store.auditRows()).map(row => row.kind)).toEqual(["client_registered", "consent_granted"]);
  });
});
