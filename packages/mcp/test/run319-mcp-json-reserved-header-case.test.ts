import { describe, expect, test } from "vitest";
import { json } from "../src/util.ts";

describe("mcp-json-reserved-header-case", () => {
  test("mcp-json-reserved-header-case", () => {
    const res = json(200, { ok: true }, { "Content-Type": "text/html", "CACHE-CONTROL": "public" });
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    await expect(json(200, undefined).text()).resolves.toBe("null");
  });
});
