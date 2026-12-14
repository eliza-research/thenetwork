import { describe, expect, test } from "vitest";
import { paginateCorpList } from "../src/corp-helpers.ts";

describe("mock-paginate-invalid-cursor", () => {
  test("mock-paginate-invalid-cursor", () => {
    expect(paginateCorpList([1, 2, 3], new URL("http://x/?cursor=garbage")).items).toEqual([]);
  });
});
