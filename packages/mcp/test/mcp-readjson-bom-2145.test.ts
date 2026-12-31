import { describe, expect, test } from "vitest";
import { readJson } from "../src/util.ts";

const req = (body: string) => new Request("https://example.com/mcp", {
  method: "POST", headers: { "content-type": "application/json" }, body,
});

describe("readJson byte-order mark", () => {
  test("a BOM-prefixed JSON object reads as that object", async () => {
    expect(await readJson(req("\uFEFF{\"grant_type\":\"authorization_code\"}")))
      .toEqual({ grant_type: "authorization_code" });
  });

  test("plain JSON and non-objects are unchanged", async () => {
    expect(await readJson(req("{\"a\":1}"))).toEqual({ a: 1 });
    expect(await readJson(req("[1,2]"))).toBeUndefined();
    expect(await readJson(req("not json"))).toBeUndefined();
  });
});
