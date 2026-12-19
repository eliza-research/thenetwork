import { describe, expect, test } from "vitest";
import { batchOf } from "../src/api/photoUpload.ts";

const file = (type: string, size = 10) => ({ type, size }) as File;

describe("batchOf", () => {
  test("a capitalised or parameterised MIME type is the allowed type it names", () => {
    expect(batchOf([file("image/JPEG")]).typesOk).toBe(true);
    expect(batchOf([file("image/png; charset=binary")]).typesOk).toBe(true);
    expect(batchOf([file("image/webp")]).typesOk).toBe(true);
  });
  test("a disallowed or missing type still fails the batch", () => {
    expect(batchOf([file("image/gif")]).typesOk).toBe(false);
    expect(batchOf([file("")]).typesOk).toBe(false);
  });
});
