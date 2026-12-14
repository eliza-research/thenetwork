import { describe, expect, test } from "vitest";
import { createPlatformErasureBridge } from "../src/bridges.ts";

describe("corp-bridges-erasure-repeat", () => {
  test("corp-bridges-erasure-repeat", async () => {
    let shreds = 0; const corp = { clock: { now: () => 1000 }, modelFlywheel: { shredMember: async () => { shreds++; return { ok: true, shreddedKeys: [{ keyId: "k1" }], purgedRecords: 2 }; }, getKey: () => undefined, shredKey: async () => ({ ok: false }) }, ageAuthority: { barPerson: () => {}, getRecord: () => ({ barred: true }) } }; const bridge = createPlatformErasureBridge(corp as never); const first = await bridge.erasePerson("p1"); const second = await bridge.erasePerson(" p1 "); expect(second).toEqual(first); expect(shreds).toBe(1); expect(bridge.listReceipts()).toHaveLength(1);
    expect(bridge.isErased("p1")).toBe(true);
  });
});
