import { describe, expect, test } from "vitest";
import { paginateCorpList } from "@vibestack/thenetwork/corp-helpers.ts";

const items = Array.from({ length: 10 }, (_, i) => i);
const page = (qs: string) => paginateCorpList(items, new URL(`http://mock/x?${qs}`));

describe("paginateCorpList strict numbers", () => {
  test("malformed limit and cursor fall back instead of truncating", () => {
    expect(page("limit=10abc").limit).toBe(50);
    expect(page("limit=2.9").limit).toBe(50);
    expect(page("limit=2&cursor=c_5junk").items).toEqual([0, 1]);
    expect(page("limit=2&cursor=c_2.9").items).toEqual([0, 1]);
  });
  test("well-formed limit and cursor still page exactly", () => {
    const p = page("limit=2&cursor=c_4");
    expect(p.items).toEqual([4, 5]);
    expect(p.nextCursor).toBe("c_6");
    expect(p.hasMore).toBe(true);
  });
});
