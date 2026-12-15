import { describe, expect, test } from "vitest";
import { createPlatformErasureBridge } from "../src/bridges.ts";

describe("corp-erasure-resolved-key-blank", () => {
  test("corp-erasure-resolved-key-blank", async () => {
    const shredded: string[] = []; const corp = { clock: { now: () => 1000 }, modelFlywheel: { shredMember: async () => ({ ok: true, shreddedKeys: [], purgedRecords: 0 }), getKey: (id: string) => id === "k1" ? {} : undefined, shredKey: async (id: string) => { shredded.push(id); return { ok: true, key: { keyId: id }, purgedRecords: 1 }; } }, ageAuthority: { barPerson: () => {}, getRecord: () => ({ barred: true }) } } as never;
    const bridge = createPlatformErasureBridge(corp, { resolveKeyIds: () => [null, "  ", 42, "k1"] as never });
    const receipt = await bridge.erasePerson("p1"); expect(receipt.shreddedKeyIds).toEqual(["k1"]); expect(shredded).toEqual(["k1"]);
  });
});
