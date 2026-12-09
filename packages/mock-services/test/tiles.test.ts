import { describe, expect, it } from "vitest";
import { handleTilesRequest } from "../src/services/tiles.ts";

function tileResponse(ifNoneMatch?: string): Response {
  const url = new URL("https://mock.invalid/tiles/0/0/0.png");
  const req = new Request(url, {
    headers: ifNoneMatch ? { "if-none-match": ifNoneMatch } : {},
  });
  const result = handleTilesRequest({} as never, req, url);
  if (!result) throw new Error("expected a tile response");
  return result.response;
}

describe("tiles If-None-Match", () => {
  it("weak-compares W/, list, and * forms (RFC 9110)", () => {
    const first = tileResponse();
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-f]+"$/);
    if (!etag) throw new Error("expected an etag");

    expect(tileResponse(etag).status).toBe(304);
    expect(tileResponse(`W/${etag}`).status).toBe(304);
    expect(tileResponse(`"other", W/${etag}`).status).toBe(304);
    expect(tileResponse(`"other",${etag}`).status).toBe(304);
    expect(tileResponse("*").status).toBe(304);
  });

  it("returns 200 for non-matching and malformed tags", () => {
    const etag = tileResponse().headers.get("etag");
    if (!etag) throw new Error("expected an etag");
    const unquoted = etag.slice(1, -1);

    expect(tileResponse('"other"').status).toBe(200);
    expect(tileResponse('W/"other"').status).toBe(200);
    expect(tileResponse(unquoted).status).toBe(200);
    expect(tileResponse(`W/${unquoted}`).status).toBe(200);
    expect(tileResponse('"unclosed').status).toBe(200);
    expect(tileResponse("not-an-etag").status).toBe(200);
  });
});
