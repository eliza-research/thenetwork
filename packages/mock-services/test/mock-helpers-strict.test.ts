import { describe, expect, it } from "vitest";
import { paginateCorpList } from "../src/corp-helpers.ts";
import { parseFormBody, stableJsonStringify } from "../src/http-helpers.ts";
describe("mock helpers strictness", () => {
  it("partial limit/cursor fall back and hash inputs stay distinct", async () => {
    const page = paginateCorpList([1, 2, 3], new URL("https://x.test/list?limit=2abc&cursor=c_2abc"));
    expect(page.items).toEqual([1, 2, 3]);
    expect(stableJsonStringify({ a: Number.NaN })).not.toBe(stableJsonStringify({ a: null }));
    const form = await parseFormBody(new Request("https://x.test/", { method: "POST", headers: { "content-type": "Application/JSON" }, body: JSON.stringify({ nested: { x: 1 } }) }));
    expect(form.nested).toBe("{\"x\":1}");
  });
});
