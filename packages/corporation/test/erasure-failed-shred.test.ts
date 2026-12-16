import { describe, expect, it } from "vitest";
import { createPlatformErasureBridge } from "../src/bridges.ts";

describe("platform erasure with a failed shred", () => {
  it("does not mark the person erased or barred when no shred succeeds", async () => {
    let barred = false;
    const corp = {
      clock: { now: () => 1_700_000_000_000 },
      modelFlywheel: {
        shredMember: async () => ({ ok: false, shreddedKeys: [], purgedRecords: 0 }),
        getKey: () => undefined,
        shredKey: async () => ({ ok: false }),
      },
      ageAuthority: {
        barPerson: () => { barred = true; },
        getRecord: () => ({ barred }),
      },
    };
    const bridge = createPlatformErasureBridge(corp as never);
    const receipt = await bridge.erasePerson("p1");
    expect(receipt.keyRingShredded).toBe(false);
    expect(receipt.ageAuthorityBarred).toBe(false);
    expect(bridge.isErased("p1")).toBe(false);
  });
});
