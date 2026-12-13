import { describe, expect, test } from "vitest";
import { paginateCorpList } from "../src/corp-helpers.ts";
describe("corp pagination strict parsing", () => {
  const items = Array.from({ length: 60 }, (_, i) => i);
  test("malformed limit and cursor fall back instead of prefix-parsing", () => {
    const bad = paginateCorpList(items, new URL("http://x/list?limit=2abc&cursor=c_2abc"));
    expect(bad.limit).toBe(50);
    expect(bad.items[0]).toBe(0);
    const good = paginateCorpList(items, new URL("http://x/list?limit=2&cursor=c_2"));
    expect(good.limit).toBe(2);
    expect(good.items).toEqual([2, 3]);
  });
});
