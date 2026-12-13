import { describe, expect, test } from "vitest";
import { isLoopbackHost, readJson } from "../src/util.ts";
describe("mcp util loopback and json", () => {
  test("ipv6 loopback forms and json media type", async () => {
    expect(isLoopbackHost("[0:0:0:0:0:0:0:1]")).toBe(true);
    expect(isLoopbackHost("[::ffff:127.0.0.1]")).toBe(true);
    expect(isLoopbackHost("[::ffff:8.8.8.8]")).toBe(false);
    const plain = new Request("https://example.com/x", { method: "POST", headers: { "content-type": "text/plain" }, body: '{"a":1}' });
    expect(await readJson(plain)).toBeUndefined();
    const json = new Request("https://example.com/x", { method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: '{"a":1}' });
    expect(await readJson(json)).toEqual({ a: 1 });
  });
});
