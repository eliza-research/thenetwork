import { describe, expect, test } from "vitest";
import { ObjectStore } from "../src/runtime/object-store.ts";

describe("core-objectstore-list-truncated-token", () => {
  test("core-objectstore-list-truncated-token", async () => {
    const store = new ObjectStore({ endpoint: "http://127.0.0.1:9", bucket: "b", accessKeyId: "a", secretAccessKey: "s", region: "us-east-1" }); (store as never as { client: unknown }).client = { send: async () => ({ Contents: [{ Key: "a/1" }, { Key: "a/2" }], IsTruncated: true }) };
    await expect(store.list({ prefix: "a/" })).resolves.toMatchObject({ isTruncated: true, nextStartAfter: "a/2" });
    (store as never as { client: unknown }).client = { send: async () => ({ Contents: [{ Key: "a/1" }], IsTruncated: false }) }; const done = await store.list({ prefix: "a/" }); expect(done.isTruncated).toBe(false); expect("nextStartAfter" in done).toBe(false);
  });
});
