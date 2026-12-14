import { describe, expect, test } from "vitest";
import { paginateCorpList } from "../src/corp-helpers.ts";

describe("mock-paginate-limit-zero", () => {
  test("mock-paginate-limit-zero", () => {
    const page = paginateCorpList([1, 2, 3], new URL("http://x/list?limit=0"));
    expect(page.limit).toBe(50); expect(page.items).toEqual([1, 2, 3]);
    expect(paginateCorpList([1, 2, 3], new URL("http://x/list?limit=2")).items).toEqual([1, 2]);
  });
});
