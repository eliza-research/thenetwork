import { describe, expect, test } from "vitest";
import { PhotoUploadLinks } from "../src/photo-upload-link.ts";

describe("platform-photo-upload-content-type-boundary", () => {
  test("platform-photo-upload-content-type-boundary", async () => {
    const sql = (async () => [{ one: 1 }]) as never; const links = new PhotoUploadLinks({ sql, photos: {} as never, hashKey: "k", now: () => 1000, origin: () => "https://example.com", held: async () => false }); const token = "A".repeat(43); const req = new Request("https://example.com/api/photos/upload", { method: "POST", headers: { "x-photo-upload-link": token, "content-type": "multipart/form-dataXYZ" }, body: "x" }); const res = await links.redeem(req, "ntwrk" as never); expect(res.status).toBe(415);
    const req2 = new Request("https://example.com/api/photos/upload", { method: "POST", headers: { "x-photo-upload-link": token, "content-type": "text/plain" }, body: "x" }); expect((await links.redeem(req2, "ntwrk" as never)).status).toBe(415);
  });
});
