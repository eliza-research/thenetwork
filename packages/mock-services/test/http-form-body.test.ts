import { describe, expect, test } from "vitest";
import { parseFormBody } from "../src/http-helpers.ts";
describe("parseFormBody strictness", () => {
  test("JSON content type case-folds and nested values drop", async () => {
    const req = new Request("http://mock.test/form", {
      method: "POST",
      headers: { "content-type": "Application/JSON; charset=utf-8" },
      body: JSON.stringify({ name: "Ada", count: 3, nested: { a: 1 }, list: [1] }),
    });
    expect(await parseFormBody(req)).toEqual({ name: "Ada", count: "3" });
  });
});
