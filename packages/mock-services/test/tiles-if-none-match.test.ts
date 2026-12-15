import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { handleTilesRequest } from "../src/services/tiles.ts";

function tile(headers: Record<string, string> = {}) {
  const url = new URL("http://mock.local/tiles/1/0/0.png");
  const req = new Request(url, { headers });
  return handleTilesRequest({} as never, req, url)!.response;
}

describe("tile If-None-Match", () => {
  it("answers 304 for weak, listed and star validators, not only the exact tag", () => {
    const etag = tile().headers.get("etag")!;
    assert.equal(tile({ "if-none-match": etag }).status, 304);
    assert.equal(tile({ "if-none-match": `W/${etag}` }).status, 304);
    assert.equal(tile({ "if-none-match": `"other", ${etag}` }).status, 304);
    assert.equal(tile({ "if-none-match": "*" }).status, 304);
    assert.equal(tile({ "if-none-match": '"other"' }).status, 200);
  });
});
