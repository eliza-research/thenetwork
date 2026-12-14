import { describe, expect, test } from "vitest";
import { batchOf } from "../src/api/photoUpload.ts";

describe("ui-photo-batch-type-case", () => {
  test("ui-photo-batch-type-case", () => {
    expect(batchOf([new File(["x"], "a.jpg", { type: "Image/JPEG" })]).typesOk).toBe(true);
    expect(batchOf([new File(["x"], "a.gif", { type: "image/gif" })]).typesOk).toBe(false);
  });
});
