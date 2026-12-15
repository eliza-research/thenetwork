import { describe, expect, test } from "vitest";
import { ObjectStore } from "../src/runtime/object-store.ts";

describe("core-objectstore-blank-key", () => {
  test("core-objectstore-blank-key", async () => {
    { const store = new ObjectStore({ endpoint: "https://example.com", bucket: "b", accessKeyId: "a", secretAccessKey: "s", region: "us-east-1" }); await expect(store.write("   ", "x")).rejects.toThrow(/key is required/); await expect(store.delete("")).rejects.toThrow(/key is required/); }
    { const store = new ObjectStore({ endpoint: "https://example.com", bucket: "b", accessKeyId: "a", secretAccessKey: "s", region: "us-east-1" }); expect(typeof store.write).toBe("function"); expect(typeof store.delete).toBe("function"); }
  });
});
