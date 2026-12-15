import { describe, expect, test } from "vitest";
import { BadImage, stripMetadata } from "../src/photos.ts";

describe("plat-strip-metadata-unknown-type", () => {
  test("plat-strip-metadata-unknown-type", () => {
    expect(() => stripMetadata(new Uint8Array([1, 2, 3]), "image/gif" as never)).toThrow(BadImage);
    expect(() => stripMetadata(new Uint8Array([1, 2, 3]), "image/webp")).toThrow(BadImage);
  });
});
