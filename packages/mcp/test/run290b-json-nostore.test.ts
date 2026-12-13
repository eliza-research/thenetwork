import { describe, expect, it } from "vitest";
import { json } from "../src/util.ts";
describe("json no-store headers", () => {
  it("cannot be overridden by caller headers", () => {
    const res = json(200, { ok: true }, { "cache-control": "public", "x-extra": "1" });
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(res.headers.get("x-extra")).toBe("1");
  });
});
