import { describe, expect, test } from "vitest";
import { handleTilesRequest } from "../src/services/tiles.ts";

describe("mock-tiles-etag-star", () => {
  test("mock-tiles-etag-star", () => {
    const star = handleTilesRequest({} as never, new Request("http://mock.local/tiles/1/0/0.png", { headers: { "if-none-match": "*" } }), new URL("http://mock.local/tiles/1/0/0.png"));
    expect(star?.response.status).toBe(304);
    const plain = handleTilesRequest({} as never, new Request("http://mock.local/tiles/1/0/0.png"), new URL("http://mock.local/tiles/1/0/0.png"));
    expect(plain?.response.status).toBe(200);
  });
});
