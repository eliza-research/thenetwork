import { describe, expect, test } from "vitest";
import { handleTilesRequest } from "../src/services/tiles.ts";

describe("mock-tiles-weak-etag", () => {
  test("mock-tiles-weak-etag", () => {
    const first = handleTilesRequest({} as never, new Request("http://x/tiles/1/0/0.png"), new URL("http://x/tiles/1/0/0.png"));
    const etag = first!.response.headers.get("etag")!;
    const second = handleTilesRequest({} as never, new Request("http://x/tiles/1/0/0.png", { headers: { "if-none-match": `W/${etag}` } }), new URL("http://x/tiles/1/0/0.png"));
    expect(second!.response.status).toBe(304);
  });
});
