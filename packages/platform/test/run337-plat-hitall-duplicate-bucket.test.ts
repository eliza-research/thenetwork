import { describe, expect, test } from "vitest";
import { MemoryPeopleStore } from "../src/store.ts";

describe("plat-hitall-duplicate-bucket", () => {
  test("plat-hitall-duplicate-bucket", async () => {
    const store = new MemoryPeopleStore();
    const bucket = { key: "k", windowMs: 60000 } as never;
    await store.hitAll([bucket, bucket], 120000, () => ({ count: true, value: null }));
    const seen = await store.hitAll([bucket], 120000, reads => ({ count: false, value: reads[0]!.used }));
    expect(seen).toBe(1);
    const store2 = new MemoryPeopleStore(); await store2.hitAll([{ key: "k", windowMs: 60000 } as never, { key: "k", windowMs: 3600000 } as never], 120000, () => ({ count: true, value: null })); const seen2 = await store2.hitAll([{ key: "k", windowMs: 60000 } as never], 120000, reads => ({ count: false, value: reads[0]!.used })); expect(seen2).toBe(1);
  });
});
