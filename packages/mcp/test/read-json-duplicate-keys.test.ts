import { describe, expect, test } from "vitest";
import { readJson } from "../src/util.ts";

const req = (body: string) => new Request("https://example.test/mcp", { method: "POST", body });

describe("readJson duplicate keys", () => {
  test("refuses a repeated top-level or nested key, including an escaped spelling", async () => {
    await expect(readJson(req('{"grant_type":"a","grant_type":"b"}'))).resolves.toBeUndefined();
    await expect(readJson(req('{"outer":{"scope":"read","scope":"write"}}'))).resolves.toBeUndefined();
    await expect(readJson(req('{"a":1,"\\u0061":2}'))).resolves.toBeUndefined();
  });

  test("still reads distinct keys and repeated values", async () => {
    await expect(readJson(req('{"a":"x","b":"x","c":{"a":"x"}}'))).resolves.toEqual({ a: "x", b: "x", c: { a: "x" } });
    await expect(readJson(req('{"a":[1,1],"b":"{\\"a\\":1,\\"a\\":2}"}'))).resolves.toEqual({ a: [1, 1], b: '{"a":1,"a":2}' });
  });
});
