import { describe, expect, test } from "vitest";
import { privateJson } from "../src/photo-pages.ts";

describe("privateJson headers", () => {
  test("extras cannot weaken the private defaults", () => {
    const res = privateJson(200, { ok: true }, { "cache-control": "public", "content-type": "text/html", "set-cookie": "x=1" });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("set-cookie")).toBe("x=1");
  });
});
