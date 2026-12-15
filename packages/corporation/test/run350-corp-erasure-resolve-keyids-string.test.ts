import { describe, expect, test } from "vitest";
import { createPlatformErasureBridge } from "../src/bridges.ts";

describe("corp-erasure-resolve-keyids-string", () => {
  test("corp-erasure-resolve-keyids-string", async () => {
    const corp = { clock: { now: () => 1000 }, modelFlywheel: { shredMember: async () => ({ ok: true, shreddedKeys: [], purgedRecords: 0 }), getKey: (id: string) => id === "key1" ? { keyId: "key1" } : undefined, shredKey: async (id: string) => id === "key1" ? { ok: true, key: { keyId: "key1" }, purgedRecords: 2 } : { ok: false } }, ageAuthority: { barPerson: () => {}, getRecord: () => ({ barred: true }) } } as never;
    const bridge = createPlatformErasureBridge(corp, { resolveKeyIds: () => "key1" as never });
    const receipt = await bridge.erasePerson("person1");
    expect(receipt.shreddedKeyIds).toContain("key1");
    expect(receipt.purgedRecords).toBe(2);
  });
});
