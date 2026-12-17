import { describe, expect, test } from "vitest";
import { handleTilesRequest } from "../src/services/tiles.ts";

describe("mock tile method handling", () => {
  test("a non-GET/HEAD tile request is a 405 naming the allowed methods", () => {
    const url = new URL("http://mock.local/tiles/1/0/0.png");
    const result = handleTilesRequest({} as never, new Request(url, { method: "POST" }), url);
    expect(result?.response.status).toBe(405);
    expect(result?.response.headers.get("allow")).toBe("GET, HEAD");
  });
});
