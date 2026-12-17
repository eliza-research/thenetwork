import { describe, expect, it } from "vitest";
import { createPlatformErasureBridge } from "../src/bridges.ts";

describe("platform erasure receipt copy", () => {
  it("mutating the returned receipt does not rewrite the audit trail", async () => {
    const corp = {
      clock: { now: () => 1_700_000_000_000 },
      modelFlywheel: {
        shredMember: async () => ({ ok: true, shreddedKeys: [{ keyId: "k1" }], purgedRecords: 2 }),
        getKey: () => undefined,
        shredKey: async () => ({ ok: false }),
      },
      ageAuthority: {
        barPerson: () => {},
        getRecord: () => ({ barred: true }),
      },
    };
    const bridge = createPlatformErasureBridge(corp as never);
    const receipt = await bridge.erasePerson("p1");
    receipt.personId = "p2";
    receipt.shreddedKeyIds.push("injected");
    expect(bridge.listReceipts()).toEqual([{
      personId: "p1", erasedAtMs: 1_700_000_000_000, shreddedKeyIds: ["k1"],
      purgedRecords: 2, keyRingShredded: true, ageAuthorityBarred: true,
    }]);
  });
});
