import { describe, expect, test } from "vitest";
import { holdingImage } from "../src/api/photosMine.ts";

describe("ui-photos-mine-image-charset", () => {
  test("ui-photos-mine-image-charset", async () => {
    (URL as { createObjectURL: unknown }).createObjectURL = () => "blob:held"; (globalThis as { fetch?: unknown }).fetch = async () => ({ status: 200, headers: { get: () => "image/jpeg; charset=binary" }, blob: async () => new Blob(["x"], { type: "image/jpeg" }), json: async () => ({}) }); const out = await holdingImage("t".repeat(43), 1); expect(out.kind).toBe("ImageShown"); expect(out.url).toBeTruthy();
    (globalThis as { fetch?: unknown }).fetch = async () => ({ status: 200, headers: { get: () => "text/html" }, blob: async () => new Blob(["x"]), json: async () => ({}) }); expect((await holdingImage("t".repeat(43), 1)).kind).toBe("ImageMissing");
  });
});
