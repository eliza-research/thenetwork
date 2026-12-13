import { describe, expect, it } from "vitest";
import { createPlatformErasureBridge } from "../src/bridges.ts";
describe("erasure bridge idempotency", () => {
  it("shreds once and returns the same receipt", async () => {
    let shreds = 0;
    const corp = {
      clock: { now: () => 1_000 },
      modelFlywheel: {
        shredMember: async () => { shreds += 1; return { ok: true, shreddedKeys: [{ keyId: "k1" }], purgedRecords: 2 }; },
        getKey: () => undefined,
        shredKey: async () => ({ ok: false }),
      },
      ageAuthority: { barPerson: () => {}, getRecord: () => ({ barred: true }) },
    } as never;
    const bridge = createPlatformErasureBridge(corp);
    const first = await bridge.erasePerson(" p1 ");
    const second = await bridge.erasePerson("p1");
    expect(shreds).toBe(1);
    expect(second).toEqual(first);
    expect(bridge.listReceipts()).toHaveLength(1);
  });
});
