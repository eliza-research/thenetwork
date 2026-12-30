import { describe, expect, test } from "vitest";
import { json } from "../src/util.ts";

describe("json response headers", () => {
  test("a caller header cannot replace the JSON content type or the no-store cache headers", () => {
    const res = json(200, { ok: true }, { "cache-control": "public, max-age=3600", "content-type": "text/html", "x-extra": "kept" });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("pragma")).toBe("no-cache");
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("x-extra")).toBe("kept");
  });
});
