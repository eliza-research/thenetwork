import { describe, expect, it } from "vitest";
import { handleTilesRequest } from "../src/services/tiles.ts";

// The tile twin issues a strong etag, but If-None-Match is evaluated with
// the weak comparison function (RFC 9110 section 13.1.2): a cache holding
// the tile may send the weak form, a list of tags, or "*". Comparing the
// raw header to the etag string missed all three and re-sent the body.
function tileRequest(init: RequestInit = {}): Response {
  const url = new URL("http://mock.local/tiles/2/1/1.png");
  const result = handleTilesRequest({} as never, new Request(url, init), url);
  if (!result) throw new Error("tile route did not match");
  return result.response;
}

describe("tile conditional requests", () => {
  it("answers 304 for the weak, list and star forms of If-None-Match", async () => {
    const first = tileRequest();
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-f]+"$/);
    await first.arrayBuffer();

    for (const header of [etag!, `W/${etag}`, `"deadbeef", ${etag}`, "*"]) {
      const res = tileRequest({ headers: { "if-none-match": header } });
      expect(res.status).toBe(304);
      expect(await res.text()).toBe("");
    }
  });

  it("still sends the tile when no listed tag matches", async () => {
    const res = tileRequest({ headers: { "if-none-match": '"deadbeef", W/"cafef00d"' } });
    expect(res.status).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  it("a refused method names the supported ones in Allow", () => {
    const res = tileRequest({ method: "POST" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
  });
});
