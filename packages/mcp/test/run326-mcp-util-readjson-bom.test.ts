import { describe, expect, test } from "vitest";
import { readJson } from "../src/util.ts";

describe("mcp-util-readjson-bom", () => {
  test("mcp-util-readjson-bom", async () => {
    const req = new Request("https://example.test/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "\uFEFF{\"a\":1}" }); expect(await readJson(req)).toEqual({ a: 1 });
    const req2 = new Request("https://example.test/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{\"a\":1}" }); expect(await readJson(req2)).toEqual({ a: 1 }); const req3 = new Request("https://example.test/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "not json" }); expect(await readJson(req3)).toBeUndefined();
  });
});
