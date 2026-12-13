// The marketing command-center assets (app.css, app.js, the font) are served
// precompressed by servePrecompressedAsset. Accept-Encoding is a weighted list
// (RFC 9110 section 12.5.3): "gzip;q=0" is a client refusing gzip, not asking
// for it, so the identity bytes must go out instead.
import { gzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";
import { servePrecompressedAsset } from "../src/server.ts";
import type { PrecompressedMarketingAsset } from "../src/web-assets.ts";

const raw = Buffer.from("body { color: oklch(0.5 0.1 200); }\n", "utf8");
const asset: PrecompressedMarketingAsset = {
  contentType: "text/css; charset=utf-8",
  raw,
  gzipped: gzipSync(raw),
  etag: '"asset-etag"',
  cacheControl: "public, max-age=300, must-revalidate",
};

const get = (acceptEncoding?: string) =>
  servePrecompressedAsset(
    new Request("http://marketing.test/assets/app.css", {
      headers: acceptEncoding === undefined ? {} : { "accept-encoding": acceptEncoding },
    }),
    asset,
  );

describe("servePrecompressedAsset Accept-Encoding", () => {
  test("gzip;q=0 refuses gzip: identity bytes, no Content-Encoding", async () => {
    for (const header of ["gzip;q=0", "gzip;q=0.000", "br, gzip;q=0", "GZIP ; q=0"]) {
      const res = get(header);
      expect(res.status, header).toBe(200);
      expect(res.headers.get("content-encoding"), header).toBeNull();
      expect(Buffer.from(await res.arrayBuffer()), header).toEqual(raw);
    }
  });

  test("a wildcard refusal also refuses gzip", async () => {
    const res = get("*;q=0");
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(Buffer.from(await res.arrayBuffer())).toEqual(raw);
  });

  test("gzip with a positive weight still gets the precompressed bytes", async () => {
    for (const header of ["gzip", "gzip;q=1", "gzip;q=0.5", "br, gzip;q=0.8", "*;q=0.5"]) {
      const res = get(header);
      expect(res.headers.get("content-encoding"), header).toBe("gzip");
      expect(Buffer.from(await res.arrayBuffer()), header).toEqual(asset.gzipped);
    }
  });

  test("no Accept-Encoding, or only other codings, gets identity", async () => {
    for (const header of [undefined, "br", "identity"]) {
      const res = get(header);
      expect(res.headers.get("content-encoding"), String(header)).toBeNull();
      expect(Buffer.from(await res.arrayBuffer()), String(header)).toEqual(raw);
    }
  });
});
