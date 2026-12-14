import { describe, expect, test } from "vitest";
import { readJson } from "../src/util.ts";

describe("mcp-read-json-content-type", () => {
  test("mcp-read-json-content-type", () => {
    const req = (ct: string) => new Request("https://example.com/token", { method: "POST", headers: { "content-type": ct }, body: JSON.stringify({ a: 1 }) });
    await expect(readJson(req("text/plain"))).resolves.toBeUndefined();
    await expect(readJson(req("application/json; charset=utf-8"))).resolves.toEqual({ a: 1 });
  });
});
