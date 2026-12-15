import { describe, expect, test } from "vitest";
import { ObjectStore } from "../src/runtime/object-store.ts";

describe("core-objectstore-blank-settings", () => {
  test("core-objectstore-blank-settings", () => {
    { const ok = { endpoint: "https://example.com", bucket: "b", accessKeyId: "k", secretAccessKey: "s", region: "us-east-1" }; expect(() => new ObjectStore({ ...ok, bucket: "  " })).toThrow(/bucket/); expect(() => new ObjectStore({ ...ok, endpoint: "" })).toThrow(/endpoint/); }
    { const ok = { endpoint: "https://example.com", bucket: "b", accessKeyId: "k", secretAccessKey: "s", region: "us-east-1" }; expect(new ObjectStore(ok)).toBeInstanceOf(ObjectStore); }
  });
});
