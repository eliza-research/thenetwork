import { describe, expect, test } from "vitest";
import { batchOf } from "../src/api/photoUpload.ts";

describe("ui-batchof-invalid-size", () => {
  test("ui-batchof-invalid-size", () => {
    { const batch = batchOf([{ size: Number.NaN, type: "image/png" }, { size: -5, type: "image/png" }, { size: 10, type: "image/png" }] as never); expect(batch.largestBytes).toBe(10); expect(batch.totalBytes).toBe(10); expect(batch.count).toBe(3); }
    { const batch = batchOf([{ size: 4, type: "image/jpeg" }, { size: 6, type: "image/png" }] as never); expect(batch.totalBytes).toBe(10); expect(batch.typesOk).toBe(true); }
  });
});
