import { describe, expect, test } from "vitest";
import { PHOTO_PAGE_API, PHOTO_PAGE_COOKIE, PhotoPages } from "../src/photo-pages.ts";

describe("plat-photo-cookie-duplicate", () => {
  test("plat-photo-cookie-duplicate", async () => {
    const valid = "a".repeat(43);
    const link = { id: "l1", app: "slop", purpose: "mine", personId: "p1", deviceHash: "hash-valid", issuedAt: 0 };
    const relay = { pageLink: async () => link, deviceId: (cookie: string) => cookie === valid ? "hash-valid" : "hash-other", linkLive: () => true, ownBytes: async () => ({ bytes: new Uint8Array([1]), contentType: "image/png" }) };
    const pages = new PhotoPages({ sql: undefined, relay, photos: {}, actions: {} } as never);
    const req = new Request("https://example.test" + PHOTO_PAGE_API + "image", { method: "POST", headers: { "x-photo-page-purpose": "mine", cookie: `${PHOTO_PAGE_COOKIE}=broken; ${PHOTO_PAGE_COOKIE}=${valid}` }, body: JSON.stringify({ token: "t", n: 1 }) });
    expect((await pages.route(req, PHOTO_PAGE_API + "image", "slop" as never)).status).toBe(200);
  });
});
