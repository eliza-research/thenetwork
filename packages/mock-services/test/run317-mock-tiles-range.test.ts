import { describe, expect, test } from "vitest";
import { handleTilesRequest } from "../src/services/tiles.ts";

describe("mock-tiles-range", () => {
  test("mock-tiles-range", () => {
    const url = new URL("http://x.test/tiles/1/0/0.png");
    const result = handleTilesRequest({} as never, new Request(url, { headers: { range: "bytes=0-9" } }), url)!;
    expect(result.response.status).toBe(206);
    expect((await result.response.arrayBuffer()).byteLength).toBe(10);
  });
});
