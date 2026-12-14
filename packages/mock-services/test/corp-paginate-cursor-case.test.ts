import { describe, expect, test } from "vitest";
import { paginateCorpList } from "../src/corp-helpers.ts";
const items = Array.from({ length: 10 }, (_, i) => i);
const page = (qs: string) => paginateCorpList(items, new URL(`http://mock/x?${qs}`));
describe("paginateCorpList cursor case", () => {
  test("an upper-case cursor prefix pages to the same offset", () => {
    expect(page("limit=2&cursor=C_4").items).toEqual([4, 5]);
    expect(page("limit=2&cursor=C_4").nextCursor).toBe("c_6");
  });
  test("the lower-case cursor and malformed cursors are unchanged", () => {
    expect(page("limit=2&cursor=c_4").items).toEqual([4, 5]);
    expect(page("limit=2&cursor=C_4junk").items).toEqual([0, 1]);
    expect(page("limit=2&cursor=x_4").items).toEqual([0, 1]);
  });
});
