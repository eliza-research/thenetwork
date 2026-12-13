import { describe, expect, it } from "vitest";
import { PhotoUploadLinks } from "../src/photo-upload-link.ts";
describe("photo upload content type", () => {
  it("refuses a lookalike multipart type with 415 before reading the body", async () => {
    const token = "a".repeat(43);
    const links = new PhotoUploadLinks({
      sql: (async () => [{ ok: 1 }]) as never,
      photos: {} as never, hashKey: "k", now: () => 0,
      origin: () => "https://example.com", held: async () => false,
    });
    const req = new Request("https://example.com/api/photos/upload", {
      method: "POST",
      headers: { "x-photo-upload-link": token, "content-type": "multipart/form-dataevil" },
      body: "x",
    });
    const res = await links.redeem(req, "ntwrk" as never);
    expect(res.status).toBe(415);
  });
});
